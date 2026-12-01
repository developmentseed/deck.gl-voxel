import { get, open, root } from 'zarrita';
import { openZarrStore } from '../storage/open.js';
import { withReadCancellation } from '../storage/store.js';
import type { ZarrStoreInput } from '../storage/types.js';
import { isRecord, readConsolidatedCatalog } from '../zarr/catalog.js';
import { parseGeoZarrMetadata } from '../zarr/geozarr-metadata.js';
import { CellReader } from './reader.js';
import type { CellField, CellFieldOptions, ZarrCellReaderOptions } from './types.js';

/**
 * Converts EPSG:3857 map meters to deck.gl's internal XY coordinates.
 * deck.gl calls these common coordinates and its projected world is 512 units wide.
 * Web Mercator's projected world width is 2 * PI * 6378137 meters.
 * The value 6378137 is the WGS84 equatorial radius in meters.
 * Multiplying by this ratio converts projected meters to deck.gl units.
 */
const MERCATOR_TO_COMMON = 512 / (2 * Math.PI * 6378137);

/**
 * Limits how many fields can load metadata and height coordinates at the same time.
 * Each field can start several HTTP requests during opening.
 * This startup limit is separate from maxRequests which limits later chunk reads.
 */
const FIELD_OPEN_CONCURRENCY = 27;

/**
 * Opens a collection of GeoZarr fields for cell rendering.
 * The data can come from HTTP Zarr storage or an Icechunk repository.
 * Each field must have GeoZarr map metadata.
 * Fields must use a north-up EPSG:3857 grid with pixel registration.
 * Z coordinates must be evenly spaced heights in meters that increase upward.
 *
 * Opening reads each field's metadata and Z coordinates.
 * Scalar chunks load when updateView selects tiles for the camera.
 * The reader owns its caches. Call dispose to cancel its reads and release those caches.
 * Passing an opened store does not transfer ownership of that store.
 * @param input - Root URL or a store whose HTTP settings are already configured.
 * @throws If field metadata or coordinates are unsupported.
 * @throws If display settings or cache limits are invalid.
 * @throws If opening fails or is cancelled.
 */
export async function openZarrCellReader(
  input: ZarrStoreInput,
  options: ZarrCellReaderOptions,
): Promise<CellReader> {
  if (
    !Number.isInteger(options.binCount) ||
    options.binCount < 1 ||
    options.binCount > 32 ||
    !options.valueRange.every(Number.isFinite) ||
    options.valueRange[0] >= options.valueRange[1] ||
    (options.maxMeshBytes !== undefined &&
      (!Number.isSafeInteger(options.maxMeshBytes) || options.maxMeshBytes <= 0))
  ) {
    throw new Error(
      'Cell sources require 1–32 bins, an increasing finite value range and a positive mesh-cache budget.',
    );
  }
  const controller = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([controller.signal, options.signal])
    : controller.signal;
  const readBatch = { controller: new AbortController() };
  const openedStore = await openZarrStore(input, {
    signal,
    ...(options.fetch && { fetch: options.fetch }),
    ...(options.storage && { storage: options.storage }),
    ...(typeof input === 'string' && { retry: true }),
  });
  const { store, nodes } = await readConsolidatedCatalog(
    withReadCancellation(openedStore, {
      signal,
      getBatchSignal: () => readBatch.controller.signal,
    }),
    signal,
  );
  const fields: CellField[] = [];
  const fieldOptions = 'fields' in options ? options.fields : selectFields(options, nodes);
  const openField = async (config: CellFieldOptions): Promise<CellField> => {
    const node = await open.v3(root(store).resolve(config.path), { kind: 'group', signal });
    const metadata = parseGeoZarrMetadata(node.attrs);
    const nativeLevel = metadata.levels[0];
    if (
      !nativeLevel ||
      metadata.crs.code !== 'EPSG:3857' ||
      metadata.registration !== 'pixel' ||
      metadata.axes.join(',') !== 'y,x' ||
      nativeLevel.affine[1] !== 0 ||
      nativeLevel.affine[3] !== 0 ||
      nativeLevel.affine[0] <= 0 ||
      nativeLevel.affine[4] >= 0
    ) {
      throw new Error(
        'Opaque GeoZarr collections currently require north-up, pixel-registered EPSG:3857 XY grids.',
      );
    }
    for (const [levelIndex, levelMetadata] of metadata.levels.entries()) {
      if (
        levelMetadata.affine[0] !== nativeLevel.affine[0] * 2 ** levelIndex ||
        levelMetadata.affine[4] !== nativeLevel.affine[4] * 2 ** levelIndex ||
        levelMetadata.affine[2] !== nativeLevel.affine[2] ||
        levelMetadata.affine[5] !== nativeLevel.affine[5]
      ) {
        throw new Error('Stored levels must share an aligned dyadic XY grid.');
      }
    }
    const coordinates = await open.v3(
      root(store).resolve(`/${config.path}/${config.verticalCoordinates}`),
      { kind: 'array', signal },
    );
    if (
      !(coordinates.is('float32') || coordinates.is('float64')) ||
      coordinates.attrs.units !== 'm' ||
      coordinates.attrs.positive !== 'up'
    ) {
      throw new Error('Expected physical positive-up meter coordinates.');
    }
    const verticalValues = await get(coordinates, null, { signal });
    const first = verticalValues.data[0],
      second = verticalValues.data[1];
    if (
      first === undefined ||
      second === undefined ||
      !Number.isFinite(first) ||
      !Number.isFinite(second) ||
      first === second ||
      !verticalValues.data.every((v, i) => Math.abs(v - first - i * (second - first)) < 1e-5)
    ) {
      throw new Error('Vertical cell centers must be uniform.');
    }
    const ground = await open.v3(root(store).resolve(`${config.path}/${config.groundElevation}`), {
      kind: 'array',
      signal,
    });
    const range = ground.attrs.actual_range;
    if (!Array.isArray(range) || range.length !== 2 || !range.every(Number.isFinite)) {
      throw new Error('Ground elevation requires an actual_range for conservative view selection.');
    }
    return {
      path: config.path,
      attributes: node.attrs,
      metadata,
      options: config,
      dimensions: [nativeLevel.arrayWidth, nativeLevel.arrayHeight, verticalValues.data.length],
      // EPSG:3857 is centered at zero. Shift by half the projected world width
      // before converting to deck.gl's 0 to 512 XY range.
      origin: [
        (nativeLevel.affine[2] + Math.PI * 6378137) * MERCATOR_TO_COMMON,
        (nativeLevel.affine[5] + Math.PI * 6378137) * MERCATOR_TO_COMMON,
        first - (second - first) / 2,
      ],
      spacing: [
        nativeLevel.affine[0] * MERCATOR_TO_COMMON,
        nativeLevel.affine[4] * MERCATOR_TO_COMMON,
        second - first,
      ],
      groundRange: [Number(range[0]), Number(range[1])],
    };
  };
  const sortedFieldOptions = Array.from(fieldOptions).sort((a, b) => a.path.localeCompare(b.path));
  const fieldEntries = sortedFieldOptions.entries();
  try {
    await Promise.all(
      Array.from(
        { length: Math.min(FIELD_OPEN_CONCURRENCY, sortedFieldOptions.length) },
        async () => {
          for (const [index, config] of fieldEntries) {
            signal.throwIfAborted();
            fields[index] = await openField(config);
          }
        },
      ),
    );
  } catch (error) {
    controller.abort(error);
    throw error;
  }
  return new CellReader(store, fields, options, controller, readBatch);
}

/**
 * Finds fields under a selected group using the consolidated catalog.
 * Without a catalog the supplied path is treated as a single field.
 */
function selectFields(
  options: Extract<ZarrCellReaderOptions, { readonly field: string }>,
  nodes: Record<string, unknown> | undefined,
): readonly CellFieldOptions[] {
  const path = options.field.replace(/^\/+|\/+$/g, '').replace(/^\.$/, '');
  let paths = [path || '.'];
  if (nodes) {
    const fields = Object.entries(nodes).flatMap(([candidate, node]) =>
      isRecord(node) && isRecord(node.attributes) && isRecord(node.attributes.multiscales)
        ? [candidate]
        : [],
    );
    paths = fields.includes(path)
      ? [path]
      : fields.filter((candidate) => !path || candidate.startsWith(`${path}/`));
    if (!paths.length) {
      throw new Error('No GeoZarr multiscale fields match the selected field or group.');
    }
  }
  return paths.map((path) => ({
    path,
    verticalCoordinates: options.verticalCoordinates,
    groundElevation: options.groundElevation,
    validity: options.validity,
  }));
}

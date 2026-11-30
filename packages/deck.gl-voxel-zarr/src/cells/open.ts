import { get, open, root } from 'zarrita';
import { readConsolidatedCatalog } from '../zarr/catalog.js';
import { parseGeoZarrMetadata } from '../zarr/geozarr-metadata.js';
import { createZarrStore, isRecord, type ZarrStoreInput } from '../zarr/store.js';
import { CellReader } from './reader.js';
import type { CellField, CellFieldOptions, ZarrCellReaderOptions } from './types.js';

const MERCATOR_TO_COMMON = 512 / (2 * Math.PI * 6378137);
const FIELD_OPEN_CONCURRENCY = 27;

/**
 * Opens north-up, pixel-registered Web Mercator fields with uniform positive-up meter Z coordinates.
 * Opens up to 27 fields concurrently, preserving field-path order.
 * Failure or cancellation aborts outstanding startup reads.
 * The returned reader owns its CPU caches and cancellation while the supplied store remains caller-owned.
 * @param input - Store root URL or an opened store with caller-configured transport.
 * @param options - Supported cell-field paths, display bins and CPU loading limits.
 * @returns An opened reader whose disposal releases its retained CPU data.
 * @throws {Error} If field metadata, coordinates, display bins or budgets are invalid.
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
  const { store, nodes } = await readConsolidatedCatalog(
    createZarrStore(input, {
      signal,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      getBatchSignal: () => readBatch.controller.signal,
      retry: true,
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

/** Expands a group prefix only when the catalog can enumerate its fields. */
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

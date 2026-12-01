import { type Group, open, root } from 'zarrita';
import { openZarrStore } from '../storage/open.js';
import { withReadCancellation } from '../storage/store.js';
import type { ZarrStore, ZarrStoreInput } from '../storage/types.js';
import { readRegularVerticalAxis } from '../zarr/coordinates.js';
import { readFieldMetadata } from '../zarr/field-metadata.js';
import { discoverStoreFields } from '../zarr/fields.js';
import { type MetadataReadResult, readStoreMetadata } from '../zarr/metadata.js';
import { CellReader } from './reader.js';
import type { CellField, CellFieldOptions, ZarrCellReaderOptions } from './types.js';

/** Sphere radius used by EPSG:3857 in meters. */
const WEB_MERCATOR_RADIUS_METERS = 6378137;
/** Width of deck.gl's Mercator world in common units rather than screen pixels. */
const DECK_WORLD_SIZE = 512;
const WEB_MERCATOR_WORLD_WIDTH_METERS = 2 * Math.PI * WEB_MERCATOR_RADIUS_METERS;
const WEB_MERCATOR_HALF_WORLD_WIDTH_METERS = WEB_MERCATOR_WORLD_WIDTH_METERS / 2;
const MERCATOR_TO_COMMON = DECK_WORLD_SIZE / WEB_MERCATOR_WORLD_WIDTH_METERS;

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
 * Z coordinates must be evenly spaced positive-up heights with declared length units.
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
  const metadataResult = await readStoreMetadata(
    withReadCancellation(openedStore, {
      signal,
      getBatchSignal: () => readBatch.controller.signal,
    }),
    signal,
  );
  const { store } = metadataResult;
  const fields: CellField[] = [];
  const groups =
    'fields' in options ? [] : await selectCellGroups(metadataResult, options.field, signal);
  const groupsByPath = new Map(groups.map((group) => [group.path, group]));
  const fieldOptions =
    'fields' in options
      ? options.fields
      : groups.map((group) => ({
          path: group.path.slice(1) || '.',
          verticalCoordinates: options.verticalCoordinates,
          groundElevation: options.groundElevation,
          validity: options.validity,
        }));
  const openField = async (config: CellFieldOptions): Promise<CellField> => {
    const location = root(store).resolve(config.path);
    const node =
      groupsByPath.get(location.path) ?? (await open.v3(location, { kind: 'group', signal }));
    const fieldMetadata = await readFieldMetadata(node, {
      defaultLevel: 'finest',
      verticalCoordinates: `/${config.path}/${config.verticalCoordinates}`,
      signal,
    });
    const metadata = fieldMetadata.geoZarr;
    const nativeLevel = fieldMetadata.level;
    if (
      !metadata ||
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
    const coordinate = fieldMetadata.coordinates.find((entry) => entry.role === 'z');
    if (
      coordinate?.positive !== 'up' ||
      fieldMetadata.dimensions.map((dimension) => dimension.role).join(',') !== 'z,y,x'
    ) {
      throw new Error('Expected physical positive-up meter coordinates.');
    }
    const vertical = await readRegularVerticalAxis(
      coordinate,
      fieldMetadata.dimensions[0]?.size ?? 0,
      signal,
    );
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
      dimensions: [nativeLevel.arrayWidth, nativeLevel.arrayHeight, vertical.count],
      // Add half the projected world width so [0, 0] maps to deck.gl's world center.
      // Scale positions and cell sizes from projected meters to common units for display.
      origin: [
        (nativeLevel.affine[2] + WEB_MERCATOR_HALF_WORLD_WIDTH_METERS) * MERCATOR_TO_COMMON,
        (nativeLevel.affine[5] + WEB_MERCATOR_HALF_WORLD_WIDTH_METERS) * MERCATOR_TO_COMMON,
        vertical.origin,
      ],
      spacing: [
        nativeLevel.affine[0] * MERCATOR_TO_COMMON,
        nativeLevel.affine[4] * MERCATOR_TO_COMMON,
        vertical.spacing,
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
 * Expands a collection path through shared field discovery.
 * An exact field path also works when the store cannot list children.
 */
async function selectCellGroups(
  metadataResult: MetadataReadResult,
  path: string,
  signal: AbortSignal,
): Promise<readonly Group<ZarrStore>[]> {
  const fields = await discoverStoreFields(metadataResult, path, signal);
  const groups = fields.filter((field) => field.kind === 'group');
  if (!groups.length) {
    throw new Error('No GeoZarr multiscale fields match the selected field or group.');
  }
  return groups;
}

import { withRangeCoalescing } from 'zarrita';
import { readFieldMetadata } from './arrays/array-interpretation.js';
import { openZarrField } from './arrays/array-selection.js';
import {
  getGridDimensions,
  getGridLimits,
  validateGridSelection,
} from './grid-preparation/grid-geometry.js';
import type { ZarrGridReaderOptions } from './grid-reader.js';
import { GridReader } from './grid-reader.js';
import { openZarrStore } from './storage/open-store.js';
import type { ZarrStoreInput } from './storage/store-types.js';

/**
 * Opens one numeric field for shared preparation in either render mode.
 * Opening reads metadata without reading scalar chunks or per-column heights.
 * Plain Zarr requires explicit placement. Supported GeoZarr supplies its own placement.
 * Icechunk is handled by storage opening and does not change field interpretation.
 * The reader owns its decoded chunk cache. Disposal releases that cache without closing the store.
 * @throws If field selection or placement is unsupported or a configured limit is invalid.
 */
export async function openZarrGridReader(
  input: ZarrStoreInput,
  options: ZarrGridReaderOptions = {},
): Promise<GridReader> {
  const { field, layout, signal } = options;
  const { maxCells } = getGridLimits(options);

  const store = await openZarrStore(input, {
    ...(options.fetch && { fetch: options.fetch }),
    ...(options.storage && { storage: options.storage }),
    ...(signal && { signal }),
  });
  const openOptions = signal ? { signal } : {};
  const node = await openZarrField(typeof input === 'string' ? withRangeCoalescing(store) : store, {
    ...openOptions,
    ...(field !== undefined && { field }),
  });
  const fieldMetadata = await readFieldMetadata(node, {
    ...openOptions,
    ...(layout && { axes: layout.axes }),
    ...(options.levelPath !== undefined && { levelPath: options.levelPath }),
    ...(options.verticalDimension && { verticalDimension: options.verticalDimension }),
    ...(options.verticalCoordinates && {
      verticalCoordinates: `/${options.verticalCoordinates.replace(/^\/+/, '')}`,
    }),
    ...(options.verticalPositive && { verticalPositive: options.verticalPositive }),
  });
  const { array, geoZarr } = fieldMetadata;

  if (!geoZarr && !layout) {
    throw new Error(
      'Plain Zarr requires an array path and a layout with axes plus origin and spacing.',
    );
  }

  if (!geoZarr && options.levelPath !== undefined) {
    throw new Error(
      'Select a plain Zarr array directly with field. The levelPath option is for GeoZarr.',
    );
  }

  if (!array.is('number')) {
    throw new Error('Grid preparation requires numeric scalar data.');
  }

  const dimensions = getGridDimensions(fieldMetadata);
  const time = fieldMetadata.dimensions.findIndex((dimension) => dimension.role === 'time');
  const frameCount = time === -1 ? 1 : (fieldMetadata.dimensions[time]?.size ?? 1);
  const fixedSelection = options.fixedDimensionIndices ?? {};

  if (time !== -1 && fixedSelection[time] !== undefined) {
    throw new Error('Fixed selections cannot select the time axis. Use frameIndex.');
  }

  validateGridSelection(fieldMetadata, { ...fixedSelection, ...(time !== -1 && { [time]: 0 }) });

  const cells = dimensions.reduce((count, size) => count * size, 1);

  if (!options.region && (!Number.isSafeInteger(cells) || cells > maxCells)) {
    throw new Error(`Zarr frame requires ${cells} cells; maxCells is ${maxCells}.`);
  }

  return new GridReader(fieldMetadata, dimensions, frameCount, options);
}

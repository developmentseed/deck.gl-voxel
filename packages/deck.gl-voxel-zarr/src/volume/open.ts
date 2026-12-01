import type { Vector3, VoxelGeometry } from 'deck.gl-voxel';
import { withRangeCoalescing } from 'zarrita';
import { createMercatorResampling } from '../projection/mercator-resampling.js';
import { openZarrStore } from '../storage/open.js';
import type { ZarrStoreInput } from '../storage/types.js';
import { readRegularVerticalAxis } from '../zarr/coordinates.js';
import { readFieldMetadata } from '../zarr/field-metadata.js';
import { openZarrField } from '../zarr/fields.js';
import { DEFAULT_MAX_CELLS } from './limits.js';
import { readZarrVolumeFrame, VolumeViewReader } from './reader.js';
import type { Axis, ZarrVolumeLayout, ZarrVolumeReader, ZarrVolumeReaderOptions } from './types.js';

/**
 * Opens a float32 volume from Zarr v2 or v3 storage.
 * Opening reads field metadata and the required coordinates without loading scalar chunks.
 * Set field to choose an array or GeoZarr group. Omit it only when there is one candidate.
 * GeoZarr supplies map placement. Plain Zarr requires an explicit layout.
 * Use readView to load chunks for the camera or readFrame to load the whole grid.
 * @param input - Root URL or an opened store whose transport is already configured.
 * @returns A reader that fetches the chunks needed for each requested frame or view.
 * @throws If field selection is ambiguous or metadata or geometry is unsupported.
 * @throws If the selected frame exceeds maxCells or a request fails or is cancelled.
 * @see https://zarr-specs.readthedocs.io/en/latest/v3/core/index.html
 * @see https://geozarr.org/conventions.html
 */
export async function openZarrVolumeReader(
  input: ZarrStoreInput,
  options: ZarrVolumeReaderOptions,
): Promise<ZarrVolumeReader> {
  const { field, layout, signal } = options;
  const maxCells = options.maxCells ?? DEFAULT_MAX_CELLS;

  if (!Number.isSafeInteger(maxCells) || maxCells < 1) {
    throw new Error('maxCells must be a positive safe integer.');
  }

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
  const { array, geoZarr, level } = fieldMetadata;
  if (!geoZarr && !layout) {
    throw new Error(
      'Plain Zarr requires an array path and a layout with axes, origin, and spacing.',
    );
  }
  if (!geoZarr && options.levelPath !== undefined) {
    throw new Error(
      'Select a plain Zarr array directly with field. The levelPath option is for GeoZarr.',
    );
  }
  if (geoZarr && (!options.verticalDimension || !options.verticalCoordinates)) {
    throw new Error('GeoZarr volumes require verticalDimension and verticalCoordinates.');
  }
  if (!array.is('float32')) {
    throw new Error('Expected a float32 Zarr array.');
  }
  const axes = fieldMetadata.dimensions.map((dimension) => dimension.role);
  const { dimensions, frameCount } = getFrameShape(
    array.shape,
    axes,
    maxCells,
    options.fixedDimensionIndices ?? {},
  );
  const depth = dimensions[2];
  let resampling: ReturnType<typeof createMercatorResampling> | undefined;
  if (geoZarr && level) {
    if (
      (fieldMetadata.attributes['spatial:transform_type'] ?? 'affine') !== 'affine' ||
      geoZarr.crs.code !== 'EPSG:4326' ||
      geoZarr.registration !== 'pixel'
    ) {
      throw new Error('Expected affine pixel-registered EPSG:4326 GeoZarr metadata.');
    }
    const coordinate = fieldMetadata.coordinates.find((entry) => entry.role === 'z');
    if (!coordinate) {
      throw new Error('GeoZarr volumes require a physical vertical coordinate.');
    }
    const vertical = await readRegularVerticalAxis(coordinate, depth, signal);
    resampling = createMercatorResampling(level, vertical, array.attrs?.valid_support_bbox);
  } else if (layout) {
    resampling = createLayoutResampling(layout, dimensions);
  }
  const scalarArray = array;
  const fillValue = scalarArray.attrs?._FillValue;
  const noDataValue = typeof fillValue === 'number' ? Math.fround(fillValue) : undefined;
  const geometry: VoxelGeometry = resampling
    ? { dimensions: resampling.dimensions, origin: resampling.origin, spacing: resampling.spacing }
    : { dimensions, ...(layout && { origin: layout.origin, spacing: layout.spacing }) };
  const viewReader = new VolumeViewReader({
    array: scalarArray,
    axes,
    dimensions,
    geometry,
    frameCount,
    fixedDimensionIndices: options.fixedDimensionIndices ?? {},
    resampling,
    noDataValue,
    maxCacheBytes: options.maxCacheBytes ?? 64 * 1024 * 1024,
    maxRequests: options.maxRequests ?? 6,
  });

  return {
    geometry,
    getDebugState: () => viewReader.getDebugState(),
    readView: (frameIndex, options) => viewReader.readView(frameIndex, options),
    dispose: () => viewReader.dispose(),
    frameCount,
    levelPath: level?.path ?? '.',
    readFrame: (frameIndex, frameSignal) =>
      readZarrVolumeFrame(
        {
          array: scalarArray,
          axes,
          dimensions,
          frameCount,
          fixedDimensionIndices: options.fixedDimensionIndices ?? {},
          resampling,
          layout,
          noDataValue,
        },
        frameIndex,
        frameSignal,
      ),
  };
}

/**
 * Finds the grid size and checks its cell count before downloading data values.
 * @param shape - Lengths of the array dimensions in storage order.
 * @param axes - Labels for those dimensions in the same order.
 * @param maxCells - Maximum cells in one frame.
 * @param fixedDimensionIndices - Fixed indices for extra stored dimensions labeled null.
 * @returns Validated XYZ dimensions and time length.
 * @throws {Error} If the array shape, axis mapping, or frame size is unsupported.
 */
function getFrameShape(
  shape: readonly number[],
  axes: readonly Axis[],
  maxCells: number,
  fixedDimensionIndices: Readonly<Record<number, number>>,
): { dimensions: Vector3; frameCount: number } {
  const width = shape[axes.indexOf('x')];
  const height = shape[axes.indexOf('y')];
  const depth = shape[axes.indexOf('z')];
  const timeAxis = axes.indexOf('time');
  const frameCount = timeAxis === -1 ? 1 : shape[timeAxis];

  if (
    axes.length !== shape.length ||
    axes.filter((axis) => axis === 'x').length !== 1 ||
    axes.filter((axis) => axis === 'y').length !== 1 ||
    axes.filter((axis) => axis === 'z').length !== 1 ||
    axes.filter((axis) => axis === 'time').length > 1 ||
    width === undefined ||
    height === undefined ||
    depth === undefined ||
    frameCount === undefined ||
    !shape.every((size) => Number.isSafeInteger(size) && size > 0)
  ) {
    throw new Error('Expected three spatial axes and at most one time axis.');
  }

  for (const [dimension, index] of Object.entries(fixedDimensionIndices)) {
    const axisIndex = Number(dimension);
    const size = shape[axisIndex];
    if (
      !Number.isSafeInteger(axisIndex) ||
      size === undefined ||
      axes[axisIndex] !== null ||
      !Number.isSafeInteger(index) ||
      index < 0 ||
      index >= size
    ) {
      throw new Error('Selection requires an in-range integer index on a null axis.');
    }
  }
  if (
    axes.some((axis, dimension) => axis === null && fixedDimensionIndices[dimension] === undefined)
  ) {
    throw new Error('Every null axis requires a selection index.');
  }

  const cells = width * height * depth;

  if (!Number.isSafeInteger(cells) || cells > maxCells) {
    throw new Error(`Zarr frame requires ${cells} cells; maxCells is ${maxCells}.`);
  }

  return { dimensions: [width, height, depth], frameCount };
}

/**
 * Checks the grid geometry and works out where to read source cells for the map.
 * @param layout - Grid corner and signed cell sizes in XYZ order.
 * @param dimensions - Cell counts in X, Y, Z order.
 * @returns Geometry and source lookups for a geographic grid, or undefined for a local grid.
 * @throws {Error} If the geometry is invalid or the geographic grid is unsupported.
 */
function createLayoutResampling(
  layout: ZarrVolumeLayout,
  [width, height, depth]: Vector3,
): ReturnType<typeof createMercatorResampling> | undefined {
  const { crs, origin, spacing } = layout;

  if (
    origin.length !== 3 ||
    !origin.every(Number.isFinite) ||
    spacing.length !== 3 ||
    !spacing.every((size) => Number.isFinite(Math.fround(size)) && Math.fround(size) !== 0)
  ) {
    throw new Error('Zarr layout requires a finite XYZ origin and finite, nonzero XYZ spacing.');
  }

  if (crs === undefined) {
    return undefined;
  }

  if (crs !== 'EPSG:4326') {
    throw new Error('The geographic Zarr layout supports EPSG:4326.');
  }

  return createMercatorResampling(
    {
      affine: [spacing[0], 0, origin[0], 0, spacing[1], origin[1]],
      arrayWidth: width,
      arrayHeight: height,
    },
    { count: depth, origin: origin[2], spacing: spacing[2] },
  );
}

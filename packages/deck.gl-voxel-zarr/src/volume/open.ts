import type { Vector3, VoxelGeometry } from 'deck.gl-voxel';
import {
  type Attributes,
  type DataType,
  type Group,
  get,
  open,
  type Readable,
  root,
  withRangeCoalescing,
  type Array as ZarrArray,
} from 'zarrita';
import { createMercatorResampling } from '../projection/mercator-resampling.js';
import { openZarrStore } from '../storage/open.js';
import type { ZarrStoreInput } from '../storage/types.js';
import { openZarrField } from '../zarr/fields.js';
import {
  hasGeoZarrMetadata,
  type MultiscaleLevel,
  parseGeoZarrMetadata,
  readGeoZarrAttributes,
} from '../zarr/geozarr-metadata.js';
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
  const location = root(node.store);
  const attributes = await readGeoZarrAttributes(location, node, openOptions);
  const isGeoZarr = hasGeoZarrMetadata(attributes);

  if (isGeoZarr && layout) {
    throw new Error('GeoZarr supplies the grid layout. Remove the plain Zarr layout option.');
  }

  if (!isGeoZarr && (!layout || node.kind !== 'array')) {
    throw new Error(
      'Plain Zarr requires an array path and a layout with axes, origin, and spacing.',
    );
  }

  if (!isGeoZarr && options.levelPath !== undefined) {
    throw new Error(
      'Select a plain Zarr array directly with field. The levelPath option is for GeoZarr.',
    );
  }

  const geoZarrField = isGeoZarr ? await readGeoZarrField(node, attributes, options) : undefined;
  const array = geoZarrField?.array ?? node;
  const axes = geoZarrField?.axes ?? layout?.axes;

  if (array.kind !== 'array' || !array.is('float32') || !axes) {
    throw new Error('Expected a float32 Zarr array.');
  }

  const { dimensions, frameCount } = getFrameShape(
    array.shape,
    axes,
    maxCells,
    options.fixedDimensionIndices ?? {},
  );
  const [width, height, depth] = dimensions;

  if (
    geoZarrField &&
    (width !== geoZarrField.resolutionLevel.arrayWidth ||
      height !== geoZarrField.resolutionLevel.arrayHeight)
  ) {
    throw new Error('GeoZarr spatial shape does not match the selected array.');
  }

  const resampling = geoZarrField
    ? await geoZarrField.createResampling(depth)
    : layout && createLayoutResampling(layout, dimensions);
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
    levelPath: geoZarrField?.resolutionLevel.path ?? '.',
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

/**
 * Opens the chosen GeoZarr array and maps named dimensions to X, Y, Z and time.
 * Additional dimensions require fixed indices in {@link ZarrVolumeReaderOptions.fixedDimensionIndices}.
 * @param node - Selected field group or directly selected array.
 * @param attributes - Map metadata collected for the field.
 * @param options - Resolution level, vertical coordinates, fixed dimension selections and cancellation.
 * @returns The array, its axes and a function to prepare the map grid once the depth is known.
 * @throws {Error} If the required metadata or axis layout is unsupported.
 */
async function readGeoZarrField(
  node: ZarrArray<DataType> | Group<Readable>,
  attributes: Attributes,
  options: ZarrVolumeReaderOptions,
): Promise<{
  array: ZarrArray<DataType>;
  axes: readonly Axis[];
  resolutionLevel: MultiscaleLevel;
  createResampling(depth: number): Promise<ReturnType<typeof createMercatorResampling>>;
}> {
  const { signal, verticalDimension, verticalCoordinates, verticalPositive = 'up' } = options;

  if (!verticalDimension || !verticalCoordinates) {
    throw new Error('GeoZarr volumes require verticalDimension and verticalCoordinates.');
  }

  if ((attributes['spatial:transform_type'] ?? 'affine') !== 'affine') {
    throw new Error('GeoZarr volumes require an affine spatial transform.');
  }

  const metadata = parseGeoZarrMetadata(attributes);
  const resolutionLevel =
    options.levelPath === undefined
      ? metadata.levels.at(-1)
      : metadata.levels.find(({ path }) => path === options.levelPath);

  if (!resolutionLevel || metadata.crs.code !== 'EPSG:4326' || metadata.registration !== 'pixel') {
    throw new Error('Expected an existing level with pixel-registered EPSG:4326 GeoZarr metadata.');
  }

  if (node.kind === 'array' && resolutionLevel.path !== '.') {
    throw new Error('Open the GeoZarr multiscale group to select an overview.');
  }

  const openOptions = signal ? { signal } : {};
  const array =
    node.kind === 'array'
      ? node
      : await open(node.resolve(resolutionLevel.path), { kind: 'array', ...openOptions });
  const xDimension = metadata.axes[metadata.xAxisIndex];
  const yDimension = metadata.axes[metadata.yAxisIndex];
  const names = array.dimensionNames;
  const axes: Axis[] = (names ?? []).map((name, dimension) => {
    if (name === xDimension) {
      return 'x';
    }
    if (name === yDimension) {
      return 'y';
    }
    if (name === verticalDimension) {
      return 'z';
    }
    if (name === 'time') {
      return 'time';
    }
    if (options.fixedDimensionIndices?.[dimension] !== undefined) {
      return null;
    }
    throw new Error('Extra GeoZarr dimensions require a fixed selection index.');
  });

  if (
    !xDimension ||
    !yDimension ||
    !names ||
    names.length !== array.shape.length ||
    new Set(names).size !== names.length ||
    !axes.includes('x') ||
    !axes.includes('y') ||
    !axes.includes('z')
  ) {
    throw new Error('Expected named GeoZarr X, Y and vertical dimensions.');
  }

  return {
    array,
    resolutionLevel,
    axes,
    /**
     * Reads heights or depths for the cell centers once the frame fits the size limit.
     * The renderer needs a starting edge and a cell size. For centers at 5 m and 15 m,
     * the size is 10 m and the first edge is at 0 m.
     * @param depth - Cell count on the vertical axis.
     * @returns The grid in the same Web Mercator coordinates as other deck.gl map layers.
     * @throws {Error} If reading coordinates fails or they aren't evenly spaced.
     */
    async createResampling(depth: number): Promise<ReturnType<typeof createMercatorResampling>> {
      const coordinates = await open(node.resolve(`/${verticalCoordinates}`), {
        kind: 'array',
        ...openOptions,
      });

      if (
        depth < 2 ||
        !(coordinates.is('float32') || coordinates.is('float64')) ||
        coordinates.attrs?.units !== 'm' ||
        coordinates.shape.length !== 1 ||
        coordinates.shape[0] !== depth
      ) {
        throw new Error('Expected at least two floating-point vertical cell centers in meters.');
      }

      const { data: heights } = await get(coordinates, null, openOptions);
      const first = heights[0];
      const second = heights[1];

      if (first === undefined || second === undefined) {
        throw new Error('GeoZarr volumes require at least two vertical cell centers.');
      }

      const step = second - first;

      if (
        !Number.isFinite(step) ||
        step === 0 ||
        !heights.every(
          (value, index) => Math.abs(value - first - index * step) <= Math.abs(step) * 1e-5,
        )
      ) {
        throw new Error('Vertical coordinates must be finite and equally spaced.');
      }

      const sign = verticalPositive === 'down' ? -1 : 1;
      const vertical = { count: depth, origin: (first - step / 2) * sign, spacing: step * sign };

      return createMercatorResampling(resolutionLevel, vertical, array.attrs?.valid_support_bbox);
    },
  };
}

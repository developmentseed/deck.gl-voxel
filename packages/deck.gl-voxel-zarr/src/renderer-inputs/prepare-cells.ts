import { type CellMesh, prepareCellMesh } from '@developmentseed/deck.gl-voxel';
import { GridSampleStatus, type PreparedGrid } from '../grid-preparation/grid-types.js';
import { getAxisCellBounds } from '../grid-preparation/vertical-coordinates.js';
import {
  extendToSourceBounds,
  type GridBounds,
  getGridEdges,
  getGridElevationScale,
  projectGridPoint,
} from './map-coordinates.js';

/**
 * Estimated bytes per input sample before boxes with the same color can be merged.
 * A run stores eight float32 fields and can exist in both a staging block and
 * the final array. Each sample also needs its two height edges and value and
 * loaded/missing flag. Reserve space for ground height and map scale and source
 * index too. This estimates the arrays created here rather than all browser memory.
 */
const MAX_CELL_BYTES =
  2 * 8 * Float32Array.BYTES_PER_ELEMENT +
  2 * Float64Array.BYTES_PER_ELEMENT +
  Float32Array.BYTES_PER_ELEMENT +
  Uint8Array.BYTES_PER_ELEMENT +
  3 * Float32Array.BYTES_PER_ELEMENT;

/**
 * Geographic cells need one mesh per latitude row because Mercator row sizes
 * differ. Cap the resulting mesh count at 4096 to avoid creating thousands more
 * renderer sublayers. This is an application limit rather than a Zarr limit.
 */
const MAX_GEOGRAPHIC_ROWS = 4096;

/** Application budget of 256 MiB for the estimated cell preparation arrays above. */
const MAX_MESH_BYTES = 256 * 1024 * 1024;

// Yield between row meshes after roughly 8 ms of work to leave time for input
// and drawing. This is a scheduling target rather than a guarantee for a single row.
const PREPARATION_YIELD_INTERVAL_MS = 8;

/**
 * Builds cell meshes from shared samples and keeps stored physical cell bounds.
 * Geographic rows use separate meshes because row heights on the map change with latitude.
 * Point heights use edges halfway between centers. A missing neighboring height leaves a gap.
 * A single height needs explicit bounds or regular placement to define cell thickness.
 * Returned meshes own their arrays. VoxelLayer applies display exaggeration and clipping.
 * @param sourceBounds - Full source XY extent. Nearby outer cells extend to these edges.
 */
export async function prepareGridCells(
  grid: PreparedGrid,
  binCount: number,
  valueRange: readonly [number, number],
  signal?: AbortSignal,
  sourceBounds?: GridBounds,
): Promise<CellMesh[]> {
  const [width, height, depth] = grid.dimensions;

  if (
    grid.values.length * MAX_CELL_BYTES + width * height * Float32Array.BYTES_PER_ELEMENT >
    MAX_MESH_BYTES
  ) {
    throw new Error(
      'Prepared cells exceed the 256 MiB mesh allocation limit. Select a smaller region or a larger step.',
    );
  }

  const edges = getGridEdges(grid);
  const farX = edges.x + width * edges.dx;
  const farY = edges.y + height * edges.dy;
  const coverage = extendToSourceBounds(
    [
      Math.min(edges.x, farX),
      Math.min(edges.y, farY),
      Math.max(edges.x, farX),
      Math.max(edges.y, farY),
    ],
    sourceBounds,
    [edges.dx, edges.dy],
  );

  if (edges.crs === 'EPSG:4326' && height > MAX_GEOGRAPHIC_ROWS) {
    throw new Error(
      `Geographic cells support up to ${MAX_GEOGRAPHIC_ROWS} row meshes. Select a smaller region or a larger Y step.`,
    );
  }

  const rowsPerMesh = edges.crs === 'EPSG:4326' ? 1 : height;
  const meshes: CellMesh[] = [];
  const planeSize = width * height;
  let deadline = performance.now() + PREPARATION_YIELD_INTERVAL_MS;

  for (let firstRow = 0; firstRow < height; firstRow += rowsPerMesh) {
    signal?.throwIfAborted();

    const rowY = edges.y + firstRow * edges.dy;
    const first = projectGridPoint(edges.x, rowY, edges.crs);
    const last = projectGridPoint(
      edges.x + width * edges.dx,
      rowY + rowsPerMesh * edges.dy,
      edges.crs,
    );
    const outerFirst = projectGridPoint(
      edges.dx > 0 ? coverage[0] : coverage[2],
      firstRow === 0 ? (edges.dy > 0 ? coverage[1] : coverage[3]) : rowY,
      edges.crs,
    );
    const outerLast = projectGridPoint(
      edges.dx > 0 ? coverage[2] : coverage[0],
      firstRow + rowsPerMesh === height
        ? edges.dy > 0
          ? coverage[3]
          : coverage[1]
        : rowY + rowsPerMesh * edges.dy,
      edges.crs,
    );
    const values = new Float32Array(width * rowsPerMesh * depth).fill(Number.NaN);
    const validity = new Uint8Array(values.length);
    const bounds = new Float64Array(values.length * 2).fill(Number.NaN);

    for (let z = 0; z < depth; z++) {
      for (let y = 0; y < rowsPerMesh; y++) {
        for (let x = 0; x < width; x++) {
          const source = x + width * (firstRow + y) + planeSize * z;
          const target = x + width * (y + rowsPerMesh * z);
          const interval = getCellInterval(grid, source, z, planeSize);

          if (!interval || grid.readiness[source] !== GridSampleStatus.Valid) {
            continue;
          }

          const first = Math.fround(interval[0]);
          const last = Math.fround(interval[1]);

          if (!Number.isFinite(first) || !Number.isFinite(last) || first === last) {
            throw new Error(
              'Native cell heights cannot be represented by the float32 cell renderer. Choose a regular vertical sampling grid.',
            );
          }

          values[target] = grid.values[source] ?? Number.NaN;
          validity[target] = 1;
          bounds[2 * target] = interval[0];
          bounds[2 * target + 1] = interval[1];
        }
      }
    }

    // Heights below are absolute physical meter bounds. Ground stays at zero
    // because this source path has no separate terrain surface to exaggerate about.
    // Cell rendering applies the requested display exaggeration after preparation.
    const mesh = await prepareCellMesh(
      {
        dimensions: [width, rowsPerMesh, depth],
        origin: [first[0], first[1], 0],
        // Explicit verticalBounds replaces regular Z geometry. The unit Z step
        // only satisfies the regular-grid shape and does not stand for one meter per layer.
        spacing: [(last[0] - first[0]) / width, (last[1] - first[1]) / rowsPerMesh, 1],
        ...(sourceBounds && {
          horizontalBounds: [outerFirst[0], outerFirst[1], outerLast[0], outerLast[1]] as const,
        }),
        verticalBounds: { layout: 'columns', values: bounds },
        values,
        valueDimensions: [width, rowsPerMesh, depth],
        valueResolutionScale: 1,
        validity,
        ground: new Float32Array(width * rowsPerMesh),
        elevationScales: Float32Array.from({ length: rowsPerMesh }, (_, y) =>
          getGridElevationScale(edges.x, rowY + (y + 0.5) * edges.dy, edges.crs),
        ),
      },
      binCount,
      valueRange,
      signal,
    );

    meshes.push(mesh);

    // Small row meshes can finish without yielding. Pause here to keep the UI responsive.
    if (performance.now() >= deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      deadline = performance.now() + PREPARATION_YIELD_INTERVAL_MS;
    }
  }

  return meshes;
}

/**
 * Uses stored intervals when available or midpoints between neighboring height
 * centers. Outer cells extend by half the nearest spacing. Missing neighbors
 * leave a gap rather than inventing a thickness across unknown heights.
 */
function getCellInterval(
  grid: PreparedGrid,
  index: number,
  z: number,
  planeSize: number,
): readonly [number, number] | undefined {
  const vertical = grid.vertical;

  if (vertical.layout === 'axis') {
    const bounds = getAxisCellBounds(vertical, z);

    return bounds.every(Number.isFinite) ? bounds : undefined;
  }

  const offset = index;
  const stride = planeSize;
  const center = vertical.centers[offset];
  const previous = vertical.centers[offset - stride];
  const next = vertical.centers[offset + stride];

  if (grid.dimensions[2] === 1) {
    throw new Error(
      'A single native height requires interval bounds or explicit regular vertical sampling.',
    );
  }

  const first =
    z === 0 && center !== undefined && next !== undefined
      ? center - (next - center) / 2
      : center !== undefined && previous !== undefined
        ? (previous + center) / 2
        : Number.NaN;
  const last =
    z === grid.dimensions[2] - 1 && center !== undefined && previous !== undefined
      ? center + (center - previous) / 2
      : center !== undefined && next !== undefined
        ? (center + next) / 2
        : Number.NaN;

  return Number.isFinite(first) && Number.isFinite(last) ? [first, last] : undefined;
}

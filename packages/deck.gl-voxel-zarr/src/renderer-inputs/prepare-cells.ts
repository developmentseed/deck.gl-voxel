import { type CellMesh, prepareCellMesh } from 'deck.gl-voxel';
import { GridSampleStatus, type PreparedGrid } from '../grid-preparation/grid-types.js';
import { getGridEdges, getGridElevationScale, projectGridPoint } from './map-coordinates.js';

/** Budget per sample for mesh blocks and their final copy plus bounds and value lookups. */
const MAX_CELL_BYTES =
  2 * 8 * Float32Array.BYTES_PER_ELEMENT +
  2 * Float64Array.BYTES_PER_ELEMENT +
  Float32Array.BYTES_PER_ELEMENT +
  Uint8Array.BYTES_PER_ELEMENT +
  3 * Float32Array.BYTES_PER_ELEMENT;
const MAX_GEOGRAPHIC_ROWS = 4096;
const MAX_MESH_BYTES = 256 * 1024 * 1024;

/**
 * Builds cell meshes from shared samples and keeps stored physical cell bounds.
 * Geographic rows use separate meshes so their footprints follow Web Mercator.
 * Point heights use edges halfway between centers. A missing neighboring height leaves a gap.
 * A single height needs explicit bounds or regular placement to define cell thickness.
 * Returned meshes own their arrays. VoxelLayer applies display exaggeration and clipping.
 */
export async function prepareGridCells(
  grid: PreparedGrid,
  binCount: number,
  valueRange: readonly [number, number],
  signal?: AbortSignal,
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

  if (edges.crs === 'EPSG:4326' && height > MAX_GEOGRAPHIC_ROWS) {
    throw new Error(
      `Geographic cells support up to ${MAX_GEOGRAPHIC_ROWS} row meshes. Select a smaller region or a larger Y step.`,
    );
  }

  const rowsPerMesh = edges.crs === 'EPSG:4326' ? 1 : height;
  const meshes: CellMesh[] = [];
  const planeSize = width * height;
  let deadline = performance.now() + 8;

  for (let firstRow = 0; firstRow < height; firstRow += rowsPerMesh) {
    signal?.throwIfAborted();

    const rowY = edges.y + firstRow * edges.dy;
    const first = projectGridPoint(edges.x, rowY, edges.crs);
    const last = projectGridPoint(
      edges.x + width * edges.dx,
      rowY + rowsPerMesh * edges.dy,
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

    const mesh = await prepareCellMesh(
      {
        dimensions: [width, rowsPerMesh, depth],
        origin: [first[0], first[1], 0],
        spacing: [(last[0] - first[0]) / width, (last[1] - first[1]) / rowsPerMesh, 1],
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
      deadline = performance.now() + 8;
    }
  }

  return meshes;
}

/** Finds cell edges without filling gaps left by missing heights. */
function getCellInterval(
  grid: PreparedGrid,
  index: number,
  z: number,
  planeSize: number,
): readonly [number, number] | undefined {
  const vertical = grid.vertical;

  if (vertical.bounds) {
    const first = vertical.bounds[z * 2];
    const last = vertical.bounds[z * 2 + 1];

    return first !== undefined && last !== undefined ? [first, last] : undefined;
  }

  if (vertical.regular) {
    const { origin, spacing } = vertical.regular;

    return [origin + z * spacing, origin + (z + 1) * spacing];
  }

  const offset = vertical.layout === 'axis' ? z : index;
  const stride = vertical.layout === 'axis' ? 1 : planeSize;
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

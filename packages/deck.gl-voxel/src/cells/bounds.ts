import type { NormalizedClipBounds, Vector3, VoxelGeometry } from '../types.js';
import { displayElevation } from './elevation.js';
import { cellVerticalEdge } from './grid.js';
import { CELL_RUN_OFFSETS, CELL_RUN_STRIDE } from './run-layout.js';
import type { CellClipBounds, CellMesh } from './types.js';

/** Reusable bounds in common X/Y units and physical Z meters. */
export type CellRunBounds = [number, number, number, number, number, number];

/**
 * Writes common-space XY and physical-meter Z bounds into target without allocating per run.
 * When false is returned the caller must ignore target because the clipped box is empty.
 * @returns Whether all three written intervals have positive length.
 */
export function writeClippedCellRunBounds(
  mesh: CellMesh,
  run: number,
  target: CellRunBounds,
  clipBounds?: CellClipBounds,
): boolean {
  const { grid, instances } = mesh;
  const offset = run * CELL_RUN_STRIDE;
  const offsetX = instances[offset + CELL_RUN_OFFSETS.x] ?? 0;
  const offsetY = instances[offset + CELL_RUN_OFFSETS.y] ?? 0;
  // Run offsets are float32 copies of native grid positions. Round back to the
  // integer index so coordinate roundoff cannot misidentify an outside cell.
  const column = Math.round(offsetX / grid.spacing[0]);
  const row = Math.round(offsetY / grid.spacing[1]);
  // Only the first and last native cells may use extended coverage edges.
  // Interior edges still come from their original sample positions and spacing.
  const x =
    column === 0 ? (grid.horizontalBounds?.[0] ?? grid.origin[0]) : grid.origin[0] + offsetX;
  const y = row === 0 ? (grid.horizontalBounds?.[1] ?? grid.origin[1]) : grid.origin[1] + offsetY;
  const endX =
    column === grid.dimensions[0] - 1
      ? (grid.horizontalBounds?.[2] ?? grid.origin[0] + offsetX + grid.spacing[0])
      : grid.origin[0] + offsetX + grid.spacing[0];
  const endY =
    row === grid.dimensions[1] - 1
      ? (grid.horizontalBounds?.[3] ?? grid.origin[1] + offsetY + grid.spacing[1])
      : grid.origin[1] + offsetY + grid.spacing[1];
  const zStart = instances[offset + CELL_RUN_OFFSETS.zStart] ?? 0;
  const zEnd = instances[offset + CELL_RUN_OFFSETS.zEnd] ?? 0;

  target[0] = Math.max(Math.min(x, endX), clipBounds?.[0] ?? -Infinity);
  target[1] = Math.max(Math.min(y, endY), clipBounds?.[1] ?? -Infinity);
  target[2] = Math.max(Math.min(zStart, zEnd), clipBounds?.[2] ?? -Infinity);
  target[3] = Math.min(Math.max(x, endX), clipBounds?.[3] ?? Infinity);
  target[4] = Math.min(Math.max(y, endY), clipBounds?.[4] ?? Infinity);
  target[5] = Math.min(Math.max(zStart, zEnd), clipBounds?.[5] ?? Infinity);

  return target[0] < target[3] && target[1] < target[4] && target[2] < target[5];
}

/**
 * Converts grid fractions from 0 to 1 to the physicalClipBounds used by VoxelLayer in cells mode.
 * Pass the full grid with X/Y in common units and Z in physical meters.
 * Fractions follow the grid's index direction even when spacing is negative.
 * Returned bounds are ordered from minimum to maximum along each axis.
 * Convert once and share these absolute bounds across the displayed tiles.
 * Do not pass inspector geometry because its Z coordinates already include display exaggeration.
 * @throws If fractions or grid coordinates are invalid or the resulting bounds are not finite.
 */
export function cellClipBoundsFromFractions(
  geometry: VoxelGeometry,
  fractions: NormalizedClipBounds,
): CellClipBounds {
  if (
    !Array.isArray(fractions) ||
    fractions.length !== 6 ||
    !fractions.every((value) => Number.isFinite(value) && value >= 0 && value <= 1) ||
    fractions[0] > fractions[3] ||
    fractions[1] > fractions[4] ||
    fractions[2] > fractions[5]
  ) {
    throw new Error('Normalized clip bounds must be increasing fractions between 0 and 1.');
  }

  const origin: Vector3 = geometry?.origin ?? [0, 0, 0];
  const spacing: Vector3 = geometry?.spacing ?? [1, 1, 1];

  if (
    !geometry ||
    !Array.isArray(geometry.dimensions) ||
    geometry.dimensions.length !== 3 ||
    !geometry.dimensions.every((value) => Number.isSafeInteger(value) && value > 0) ||
    !Array.isArray(origin) ||
    origin.length !== 3 ||
    !origin.every(Number.isFinite) ||
    !Array.isArray(spacing) ||
    spacing.length !== 3 ||
    !spacing.every((value) => Number.isFinite(value) && value !== 0)
  ) {
    throw new Error(
      'Cell slicing requires finite grid coordinates, nonzero spacing and positive integer dimensions.',
    );
  }

  const upper: Vector3 = [fractions[3], fractions[4], fractions[5]];
  const result: [number, number, number, number, number, number] = [0, 0, 0, 0, 0, 0];

  for (const axis of [0, 1, 2] as const) {
    const extent = spacing[axis] * geometry.dimensions[axis];
    const a = origin[axis] + fractions[axis] * extent;
    const b = origin[axis] + upper[axis] * extent;

    if (!Number.isFinite(a) || !Number.isFinite(b)) {
      throw new Error('Cell slicing domain coordinates must remain finite.');
    }

    result[axis] = Math.min(a, b);
    result[axis + 3] = Math.max(a, b);
  }

  return result;
}

/**
 * Displayed common-space bounds, optionally restricted to native Z indices and physical clip bounds.
 * @param zRange - Source Z indices used by the chunk inspector. Includes the start and excludes the end.
 * @param clipBounds - Kept common X/Y and physical-meter Z bounds, applied before exaggeration.
 */
export function getCellMeshBounds(
  mesh: CellMesh,
  exaggeration: number,
  zRange?: readonly [number, number],
  clipBounds?: CellClipBounds,
): [number, number, number, number, number, number] {
  const { grid, instances } = mesh;
  const x0 = grid.horizontalBounds?.[0] ?? grid.origin[0],
    y0 = grid.horizontalBounds?.[1] ?? grid.origin[1],
    x1 = grid.horizontalBounds?.[2] ?? grid.origin[0] + grid.spacing[0] * grid.dimensions[0],
    y1 = grid.horizontalBounds?.[3] ?? grid.origin[1] + grid.spacing[1] * grid.dimensions[1],
    gridLowX = Math.min(x0, x1),
    gridLowY = Math.min(y0, y1),
    gridHighX = Math.max(x0, x1),
    gridHighY = Math.max(y0, y1);
  let low = Infinity,
    high = -Infinity,
    lowX = clipBounds ? Infinity : gridLowX,
    lowY = clipBounds ? Infinity : gridLowY,
    highX = clipBounds ? -Infinity : gridHighX,
    highY = clipBounds ? -Infinity : gridHighY;
  const runBounds: CellRunBounds = [0, 0, 0, 0, 0, 0];
  const cut0 = zRange ? grid.origin[2] + zRange[0] * grid.spacing[2] : -Infinity,
    cut1 = zRange ? grid.origin[2] + zRange[1] * grid.spacing[2] : Infinity;

  for (let i = 0; i < instances.length; i += CELL_RUN_STRIDE) {
    let physicalLow: number, physicalHigh: number;

    if (clipBounds) {
      if (!writeClippedCellRunBounds(mesh, i / CELL_RUN_STRIDE, runBounds, clipBounds)) {
        continue;
      }

      physicalLow = runBounds[2];
      physicalHigh = runBounds[5];
    } else {
      // Without clipping the XY bounds cover the full grid. Only run heights need scanning.
      const zStart = instances[i + CELL_RUN_OFFSETS.zStart] ?? 0;
      const zEnd = instances[i + CELL_RUN_OFFSETS.zEnd] ?? 0;

      physicalLow = Math.min(zStart, zEnd);
      physicalHigh = Math.max(zStart, zEnd);
    }

    const x = Math.round((instances[i + CELL_RUN_OFFSETS.x] ?? 0) / grid.spacing[0]);
    const y = Math.round((instances[i + CELL_RUN_OFFSETS.y] ?? 0) / grid.spacing[1]);
    const nativeCut0 =
      zRange && grid.verticalBounds ? cellVerticalEdge(grid, x, y, zRange[0], false) : cut0;
    const nativeCut1 =
      zRange && grid.verticalBounds ? cellVerticalEdge(grid, x, y, zRange[1] - 1, true) : cut1;
    const keptLow = Math.max(physicalLow, Math.min(nativeCut0, nativeCut1));
    const keptHigh = Math.min(physicalHigh, Math.max(nativeCut0, nativeCut1));

    if (keptLow >= keptHigh) {
      continue;
    }

    if (clipBounds) {
      lowX = Math.min(lowX, runBounds[0]);
      lowY = Math.min(lowY, runBounds[1]);
      highX = Math.max(highX, runBounds[3]);
      highY = Math.max(highY, runBounds[4]);
    }

    const a =
        displayElevation(keptLow, instances[i + CELL_RUN_OFFSETS.ground] ?? 0, exaggeration) *
        (instances[i + CELL_RUN_OFFSETS.elevationScale] ?? 1),
      b =
        displayElevation(keptHigh, instances[i + CELL_RUN_OFFSETS.ground] ?? 0, exaggeration) *
        (instances[i + CELL_RUN_OFFSETS.elevationScale] ?? 1);

    low = Math.min(low, a, b);
    high = Math.max(high, a, b);
  }

  if (!Number.isFinite(low)) {
    low = 0;
    high = 0;

    if (clipBounds) {
      lowX = Math.max(gridLowX, Math.min(gridHighX, clipBounds[0]));
      lowY = Math.max(gridLowY, Math.min(gridHighY, clipBounds[1]));
      highX = lowX;
      highY = lowY;
    }
  }

  return [lowX, lowY, low, highX, highY, high];
}

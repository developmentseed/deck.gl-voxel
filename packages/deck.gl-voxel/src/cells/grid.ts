import type { CellGrid } from './types.js';

/** Looks up an overview value only where the native cell is measured. */
export function cellValue(grid: CellGrid, x: number, y: number, z: number): number {
  const [w, h, d] = grid.dimensions;
  const index = x + w * (y + h * z);
  const valid = grid.validityIsBitPacked
    ? (grid.validity[index >> 3] ?? 0) & (1 << (index & 7))
    : grid.validity[index];
  if (x < 0 || y < 0 || z < 0 || x >= w || y >= h || z >= d || !valid) {
    return Number.NaN;
  }
  const [vw, vh] = grid.valueDimensions;
  const valueIndex =
    Math.floor(x / grid.valueResolutionScale) +
    vw * (Math.floor(y / grid.valueResolutionScale) + vh * z);
  if (grid.valueIndices) {
    let low = 0,
      high = grid.valueIndices.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if ((grid.valueIndices[mid] ?? Infinity) < valueIndex) {
        low = mid + 1;
      } else {
        high = mid;
      }
    }
    return grid.valueIndices[low] === valueIndex ? (grid.values[low] ?? Number.NaN) : Number.NaN;
  }
  return grid.values[valueIndex] ?? Number.NaN;
}

/** Reads one physical cell edge while keeping native interval and regular geometry in one place. */
export function cellVerticalEdge(
  grid: CellGrid,
  x: number,
  y: number,
  z: number,
  end: boolean,
): number {
  const bounds = grid.verticalBounds;

  if (!bounds) {
    return grid.origin[2] + (z + Number(end)) * grid.spacing[2];
  }

  const index =
    bounds.layout === 'axis' ? z : x + grid.dimensions[0] * (y + grid.dimensions[1] * z);

  return bounds.values[index * 2 + Number(end)] ?? Number.NaN;
}

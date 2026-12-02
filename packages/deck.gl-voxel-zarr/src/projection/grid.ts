import { lngLatToWorld, unitsPerMeter, worldToLngLat } from '@math.gl/web-mercator';
import type { PreparedGrid } from '../grid/types.js';

/** EPSG:3857 uses this sphere radius in meters. deck.gl uses a 512-unit world. */
const MERCATOR_RADIUS_METERS = 6378137;
const COMMON_WORLD_SIZE = 512;
const PROJECTED_WORLD_WIDTH = 2 * Math.PI * MERCATOR_RADIUS_METERS;
const PROJECTED_TO_COMMON = COMMON_WORLD_SIZE / PROJECTED_WORLD_WIDTH;

/** Axis-aligned cell edges in source units before projection. */
export function getGridEdges(grid: Pick<PreparedGrid, 'horizontal'>) {
  const [dx, skewX, centerX, skewY, dy, centerY] = grid.horizontal.affine;

  if (skewX !== 0 || skewY !== 0) {
    throw new Error('The current renderers require axis-aligned XY placement.');
  }

  const crs = grid.horizontal.crs?.code;

  if (grid.horizontal.crs && crs !== 'EPSG:4326' && crs !== 'EPSG:3857') {
    throw new Error('The current renderers support local coordinates or EPSG:4326 or EPSG:3857.');
  }

  return { dx, dy, x: centerX - dx / 2, y: centerY - dy / 2, crs };
}

/** Projects an XY point to deck.gl common coordinates while leaving local coordinates unchanged. */
export function projectGridPoint(
  x: number,
  y: number,
  crs: string | undefined,
): readonly [number, number] {
  if (crs === 'EPSG:4326') {
    if (x < -180 || x > 180 || y < -85 || y > 85) {
      throw new Error(
        'Geographic grids must lie inside Web Mercator without crossing the antimeridian.',
      );
    }

    return lngLatToWorld([x, y]);
  }

  return crs === 'EPSG:3857'
    ? [
        (x + PROJECTED_WORLD_WIDTH / 2) * PROJECTED_TO_COMMON,
        (y + PROJECTED_WORLD_WIDTH / 2) * PROJECTED_TO_COMMON,
      ]
    : [x, y];
}

/** Common units per physical meter at this row. Local grids use one unit per meter. */
export function getGridElevationScale(x: number, y: number, crs: string | undefined): number {
  if (!crs) {
    return 1;
  }

  const latitude = crs === 'EPSG:4326' ? y : worldToLngLat([...projectGridPoint(x, y, crs)])[1];

  return unitsPerMeter(latitude);
}

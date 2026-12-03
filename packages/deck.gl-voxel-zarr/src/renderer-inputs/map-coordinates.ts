import { pixelIsPointToArea } from '@developmentseed/affine';
import { type Bounds, epsgResolver, projectionFunctions } from '@developmentseed/proj';
import { lngLatToWorld, unitsPerMeter, worldToLngLat } from '@math.gl/web-mercator';
import type { PreparedGrid } from '../grid-preparation/grid-types.js';

// Development Seed resolves this built-in EPSG definition without a network
// request. Its functions convert projected meters to the longitude and latitude
// expected by math.gl. math.gl then converts those angles to deck.gl common units.
const webMercator = projectionFunctions(await epsgResolver(3857));

/**
 * Stop geographic grids at 85 degrees north or south. The map stretches cells
 * heavily near the poles so this package keeps some distance from them. This is
 * our supported range rather than the exact limit of Web Mercator.
 */
export const MAX_MAP_LATITUDE = 85;

/** Longitudes use one world from -180 to 180 degrees. Antimeridian wrapping is not supported here. */
export const MAX_MAP_LONGITUDE = 180;

// Allow a small rounding error when an outside edge is one cell width away.
// Without it a calculated distance just above one cell could leave a visible gap.
const EDGE_ROUNDING_TOLERANCE = 1e-8;

/** XY bounds in source coordinates, ordered minimum X/Y then maximum X/Y. */
export type GridBounds = Readonly<Bounds>;

/**
 * Extends coarse boundary cells to nearby source edges without moving interior samples.
 * Renderers use their existing nearest-edge sampling for the added coverage.
 * A camera crop farther than one coarse cell from an edge keeps its own extent.
 */
export function extendToSourceBounds(
  bounds: GridBounds,
  source: GridBounds | undefined,
  spacing: readonly [number, number],
): GridBounds {
  if (!source) {
    return bounds;
  }

  const result: [number, number, number, number] = [...bounds];

  for (const axis of [0, 1] as const) {
    for (const side of [0, 1] as const) {
      const index = axis + side * 2;
      const edge = bounds[index] ?? 0;
      const limit = source[index] ?? 0;

      if (Math.abs(edge - limit) <= Math.abs(spacing[axis]) * (1 + EDGE_ROUNDING_TOLERANCE)) {
        result[index] = limit;
      }
    }
  }

  return result;
}

/** Axis-aligned cell edges in source units before projection. */
export function getGridEdges(grid: Pick<PreparedGrid, 'horizontal'>) {
  // The stored transform places cell centers. Ask the affine library to move
  // half a cell back to the outside edges. This also works when an axis runs backwards.
  const [dx, skewX, x, skewY, dy, y] = pixelIsPointToArea(grid.horizontal.affine);

  // These renderers expect rows and columns to line up with X and Y. A rotated
  // or slanted grid needs a different way to place its cells before it can be rendered.
  if (skewX !== 0 || skewY !== 0) {
    throw new Error('The current renderers require axis-aligned XY placement.');
  }

  const crs = grid.horizontal.crs?.code;

  // TODO: Resolve each source CRS with @developmentseed/proj before lifting this restriction.
  // Resample volumes onto a regular map grid and support projected cell footprints.
  if (grid.horizontal.crs && crs !== 'EPSG:4326' && crs !== 'EPSG:3857') {
    throw new Error('The current renderers support local coordinates or EPSG:4326 or EPSG:3857.');
  }

  return { dx, dy, x, y, crs };
}

/** Projects an XY point to deck.gl common coordinates while leaving local coordinates unchanged. */
export function projectGridPoint(
  x: number,
  y: number,
  crs: string | undefined,
): readonly [number, number] {
  if (crs === 'EPSG:4326') {
    if (
      x < -MAX_MAP_LONGITUDE ||
      x > MAX_MAP_LONGITUDE ||
      y < -MAX_MAP_LATITUDE ||
      y > MAX_MAP_LATITUDE
    ) {
      throw new Error(
        'Geographic grids must lie inside Web Mercator without crossing the antimeridian.',
      );
    }

    return lngLatToWorld([x, y]);
  }

  if (crs === 'EPSG:3857') {
    const [longitude, latitude] = webMercator.projectTo4326(x, y);

    return lngLatToWorld([longitude, latitude]);
  }

  return [x, y];
}

/** Common units per physical meter at this row. Local grids use one unit per meter. */
export function getGridElevationScale(x: number, y: number, crs: string | undefined): number {
  if (!crs) {
    return 1;
  }

  const latitude = crs === 'EPSG:4326' ? y : webMercator.projectTo4326(x, y)[1];

  // Common map units stretch with latitude. Keep physical meters separate so
  // display exaggeration can be applied later without changing source coordinates.
  return unitsPerMeter(latitude);
}

/** Converts camera positions in common coordinates back to the grid's source CRS. */
export function unprojectGridPoint(
  x: number,
  y: number,
  crs: string | undefined,
): readonly [number, number] {
  if (crs === 'EPSG:4326') {
    return worldToLngLat([x, y]);
  }

  if (crs === 'EPSG:3857') {
    const [longitude, latitude] = worldToLngLat([x, y]);

    return webMercator.projectFrom4326(longitude, latitude);
  }

  return [x, y];
}

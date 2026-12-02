import { pixelIsPointToArea } from '@developmentseed/affine';
import { epsgResolver, projectionFunctions } from '@developmentseed/proj';
import { lngLatToWorld, unitsPerMeter } from '@math.gl/web-mercator';
import type { PreparedGrid } from '../grid-preparation/grid-types.js';

// This built-in definition resolves locally before any renderer can request a conversion.
const webMercator = projectionFunctions(await epsgResolver(3857));

/** Axis-aligned cell edges in source units before projection. */
export function getGridEdges(grid: Pick<PreparedGrid, 'horizontal'>) {
  const [dx, skewX, x, skewY, dy, y] = pixelIsPointToArea(grid.horizontal.affine);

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
    if (x < -180 || x > 180 || y < -85 || y > 85) {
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

  return unitsPerMeter(latitude);
}

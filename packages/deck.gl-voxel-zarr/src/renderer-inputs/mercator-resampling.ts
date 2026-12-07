/**
 * @file Converts geographic samples to the regular map grid used by volume rendering.
 *
 * Latitude rows do not stay evenly spaced when projected to Web Mercator. A 3D
 * volume texture needs regular spacing so these lookups blend source values at
 * fixed map positions. Missing values and samples still loading remain distinct
 * during that blend so partial reads do not invent finished data.
 */

import type { Affine } from '@developmentseed/affine';
import type { Vector3, VoxelData } from '@developmentseed/deck.gl-voxel';
import { lngLatToWorld, unitsPerMeter, worldToLngLat } from '@math.gl/web-mercator';
import type { Chunk } from 'zarrita';
import { DEFAULT_MAX_CELLS } from '../grid-preparation/grid-types.js';
import {
  extendToSourceBounds,
  type GridBounds,
  MAX_MAP_LATITUDE,
  MAX_MAP_LONGITUDE,
} from './map-coordinates.js';

// Positions within this fraction of a source cell count as an exact sample.
// A tiny interpolation weight must not turn a missing sample into a neighboring value.
const CELL_INDEX_TOLERANCE = 1e-8;

// A calculated edge may be 9.999999999 instead of 10. Allow a small difference
// before floor and ceil so that rounding does not add a whole row or column.
const MAP_INDEX_TOLERANCE = 1e-8;

/** Two source cell indices and the share taken from the second one. The first gets the rest. */
type AxisSample = readonly [lower: number, upper: number, weight: number];

/** Size of the horizontal grid and how its row and column indices map to degrees. */
interface GeographicGrid {
  /**
   * Affine transform from cell-edge indices to longitude and latitude in degrees.
   * North-up grids use [dx, 0, west, 0, dy, north] with dx positive and dy negative.
   */
  readonly affine: Affine;
  readonly arrayWidth: number;
  readonly arrayHeight: number;
}

/** Vertical cell geometry, in meters with positive up. */
interface VerticalGrid {
  readonly count: number;
  readonly origin: number;
  readonly spacing: number;
}

/** Where the grid sits on the map and which source cells to blend for each row and column. */
export interface MercatorResamplingPlan {
  readonly dimensions: Vector3;
  readonly origin: Vector3;
  readonly spacing: Vector3;
  readonly columns: readonly AxisSample[];
  readonly rows: readonly AxisSample[];
}

/**
 * Resamples longitude and latitude values onto a regular Web Mercator grid.
 * A degree of latitude covers more map space near the poles than at the equator.
 * Blends neighboring source values to give the renderer evenly spaced map samples.
 * @param values - XYZ grid values with X varying fastest, then Y, then Z.
 * @param dimensions - Cell counts in XYZ order.
 * @param origin - West and north edges in degrees and the bottom edge in meters.
 * @param spacing - X and Y cell sizes in degrees and Z in meters. Negative Y means rows go south.
 * @returns A new values array and a grid in deck.gl's shared map coordinates.
 * @throws If bounds or vertical geometry or array size are invalid.
 */
export function resampleGeographicVolumeToMercator(
  values: Float32Array,
  dimensions: Vector3,
  origin: Vector3,
  spacing: Vector3,
): VoxelData {
  const [width, height, depth] = dimensions;

  if (
    !dimensions.every((size) => Number.isSafeInteger(size) && size > 0) ||
    values.length !== width * height * depth
  ) {
    throw new Error('Geographic volume dimensions must match the scalar array.');
  }

  if (!Number.isFinite(origin[2]) || !Number.isFinite(spacing[2]) || spacing[2] === 0) {
    throw new Error('Geographic volume requires a finite vertical origin and nonzero spacing.');
  }

  const resampling = createMercatorResampling(
    {
      affine: [spacing[0], 0, origin[0], 0, spacing[1], origin[1]],
      arrayWidth: width,
      arrayHeight: height,
    },
    { count: depth, origin: origin[2], spacing: spacing[2] },
  );

  return resampleVolumeFrame(
    { data: values, shape: [depth, height, width], stride: [width * height, width, 1] },
    resampling,
  );
}

/**
 * Builds source-cell lookups for each row and column of the map grid.
 * Reuse them across time steps while the source geometry stays unchanged.
 * Uses the middle latitude to convert physical heights to one map scale for the grid.
 *
 * @param sourceGrid - North-up grid in degrees. Coordinates describe cell edges.
 * @param vertical - First vertical grid edge and signed cell size in meters. Positive Z is up.
 * @param boundsOverride - Optional [west, south, east, north] edges in degrees instead of calculated bounds.
 * @returns Map grid geometry and a lookup for blending source cells.
 * @throws If the grid transform or bounds are unsupported by the map grid.
 */
export function createMercatorResampling(
  sourceGrid: GeographicGrid,
  vertical: VerticalGrid,
  boundsOverride?: unknown,
  options: {
    readonly alignToMapGrid?: boolean;
    readonly maxCells?: number;
    readonly sourceBounds?: GridBounds;
  } = {},
): MercatorResamplingPlan {
  const [dx, skewX, westEdge, skewY, dy, northEdge] = sourceGrid.affine;
  const { arrayWidth: width, arrayHeight: height } = sourceGrid;

  if (
    !sourceGrid.affine.every(Number.isFinite) ||
    dx <= 0 ||
    dy >= 0 ||
    skewX !== 0 ||
    skewY !== 0
  ) {
    throw new Error('Geographic Zarr volumes require a north-up affine.');
  }

  const eastEdge = westEdge + dx * width;
  const southEdge = northEdge + dy * height;
  const bounds =
    boundsOverride ??
    (options.alignToMapGrid
      ? extendToSourceBounds([westEdge, southEdge, eastEdge, northEdge], options.sourceBounds, [
          dx,
          dy,
        ])
      : [westEdge, southEdge, eastEdge, northEdge]);

  if (!isGridBounds(bounds)) {
    throw new Error('Geographic grid bounds must contain four finite coordinates.');
  }

  const [west, south, east, north] = bounds;

  if (
    west < -MAX_MAP_LONGITUDE ||
    east > MAX_MAP_LONGITUDE ||
    west >= east ||
    south < -MAX_MAP_LATITUDE ||
    north > MAX_MAP_LATITUDE ||
    south >= north
  ) {
    throw new Error(
      'Geographic grid must be inside Web Mercator and cannot cross the antimeridian.',
    );
  }

  const [minX, minY] = lngLatToWorld([west, south]);
  const [maxX, maxY] = lngLatToWorld([east, north]);
  // Adaptive crops must share the same map spacing. Otherwise every pan would
  // change interpolation positions and make unchanged data appear to move.
  // Longitude has a constant Mercator scale so it sets both horizontal cell sizes.
  const spacingX = options.alignToMapGrid
    ? lngLatToWorld([dx, 0])[0] - lngLatToWorld([0, 0])[0]
    : (maxX - minX) / width;
  const spacingY = options.alignToMapGrid ? spacingX : (maxY - minY) / height;
  const baseX = lngLatToWorld([westEdge, 0])[0];
  // Use the source longitude edge as the X anchor and the map origin as the Y
  // anchor. Floor and ceil enclose the crop on this fixed grid rather than moving
  // the output grid to each new camera boundary.
  const firstColumn = options.alignToMapGrid
    ? Math.floor((minX - baseX) / spacingX + MAP_INDEX_TOLERANCE)
    : 0;
  const columnCount = options.alignToMapGrid
    ? Math.ceil((maxX - baseX) / spacingX - MAP_INDEX_TOLERANCE) - firstColumn
    : width;
  const originX = options.alignToMapGrid ? baseX + firstColumn * spacingX : minX;
  const firstRow = options.alignToMapGrid ? Math.floor(minY / spacingY + MAP_INDEX_TOLERANCE) : 0;
  const rowCount = options.alignToMapGrid
    ? Math.ceil(maxY / spacingY - MAP_INDEX_TOLERANCE) - firstRow
    : height;
  const originY = options.alignToMapGrid ? firstRow * spacingY : minY;
  const maxCells = options.maxCells ?? (options.alignToMapGrid ? DEFAULT_MAX_CELLS : Infinity);

  if (
    !Number.isSafeInteger(columnCount) ||
    columnCount < 1 ||
    !Number.isSafeInteger(rowCount) ||
    rowCount < 1 ||
    columnCount * rowCount * vertical.count > maxCells
  ) {
    throw new Error(
      'Projected volume exceeds maxCells. Select a smaller region or coarser sampling.',
    );
  }

  const verticalScale = unitsPerMeter((south + north) / 2);
  // Both source and output values sit at cell centers. The +0.5 finds an output
  // center and the -0.5 below turns its source position into an index between centers.
  const columns = Array.from({ length: columnCount }, (_, index) => {
    const longitude = options.alignToMapGrid
      ? worldToLngLat([originX + (index + 0.5) * spacingX, 0])[0]
      : west + ((index + 0.5) * (east - west)) / width;

    return sampleAxis((longitude - westEdge) / dx - 0.5, width);
  });
  const rows = Array.from({ length: rowCount }, (_, index) => {
    const latitude = worldToLngLat([minX, originY + (index + 0.5) * spacingY])[1];

    return sampleAxis((latitude - northEdge) / dy - 0.5, height);
  });

  return {
    dimensions: [columnCount, rowCount, vertical.count],
    origin: [originX, originY, vertical.origin * verticalScale],
    spacing: [spacingX, spacingY, vertical.spacing * verticalScale],
    columns,
    rows,
  };
}

function isGridBounds(value: unknown): value is GridBounds {
  return (
    Array.isArray(value) &&
    value.length === 4 &&
    value.every(
      (coordinate: unknown) => typeof coordinate === 'number' && Number.isFinite(coordinate),
    )
  );
}

/**
 * Finds the two neighboring source cells to blend. At the edges, use the nearest outer cell.
 * @param index - Source position in cell units. For example,
 * 1.25 uses 75% of cell 1 and 25% of cell 2.
 * @param count - Number of source cells on this axis.
 * @returns The source neighbors and the weight for the upper index.
 */
function sampleAxis(index: number, count: number): AxisSample {
  const bounded = Math.max(0, Math.min(count - 1, index));
  const nearest = Math.round(bounded);

  // Treat a position very close to a whole index as that exact sample. A tiny
  // rounding error must not replace a missing value with part of its neighbor.
  const position = Math.abs(bounded - nearest) <= CELL_INDEX_TOLERANCE ? nearest : bounded;
  const lower = Math.floor(position);

  return [lower, Math.min(lower + 1, count - 1), position - lower];
}

/**
 * Resamples each horizontal source layer onto the Web Mercator grid.
 * Each output sample blends up to four neighbors. Missing values contribute no weight.
 * If a neighbor used in this blend is still loading the output stays NaN until it arrives.
 * This prevents an incomplete blend from looking like a finished value.
 * @param frame - Decoded frame with dimensions in Z/Y/X order.
 * @param resampling - Source indices and blend weights for each output row and column.
 * @param noDataValue - Optional value that marks missing cells.
 * @param loadedMask - Readiness flags in frame stride order. Zero means the cell has not loaded.
 * @returns A new grid with X changing fastest in memory.
 */
export function resampleVolumeFrame(
  frame: Chunk<'float32'>,
  resampling: MercatorResamplingPlan,
  noDataValue?: number,
  loadedMask?: Uint8Array,
): VoxelData {
  const [width, height, depth] = resampling.dimensions;
  const [strideZ = 0, strideY = 0, strideX = 0] = frame.stride;
  const values = new Float32Array(width * height * depth);

  for (let z = 0; z < depth; z++) {
    for (const [y, row] of resampling.rows.entries()) {
      for (const [x, column] of resampling.columns.entries()) {
        let sum = 0;
        let weight = 0;
        let ready = true;

        for (const j of [0, 1] as const) {
          for (const i of [0, 1] as const) {
            const value = frame.data[z * strideZ + row[j] * strideY + column[i] * strideX];
            const contribution =
              (i === 0 ? 1 - column[2] : column[2]) * (j === 0 ? 1 - row[2] : row[2]);

            if (
              contribution > 0 &&
              loadedMask &&
              !loadedMask[z * strideZ + row[j] * strideY + column[i] * strideX]
            ) {
              ready = false;
            }

            if (value !== undefined && Number.isFinite(value) && value !== noDataValue) {
              sum += value * contribution;
              weight += contribution;
            }
          }
        }

        values[x + width * (y + height * z)] = ready && weight > 0 ? sum / weight : Number.NaN;
      }
    }
  }

  return {
    values,
    dimensions: resampling.dimensions,
    origin: resampling.origin,
    spacing: resampling.spacing,
  };
}

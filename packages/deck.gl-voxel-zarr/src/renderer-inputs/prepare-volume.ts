import type { VoxelData, VoxelGeometry } from '@developmentseed/deck.gl-voxel';
import type { PreparedGrid } from '../grid-preparation/grid-types.js';
import { getRegularVerticalAxis } from '../grid-preparation/vertical-coordinates.js';
import {
  type GridBounds,
  getGridEdges,
  getGridElevationScale,
  projectGridPoint,
} from './map-coordinates.js';
import {
  createMercatorResampling,
  type MercatorResamplingPlan,
  resampleVolumeFrame,
} from './mercator-resampling.js';

/** Display placement and allocation settings for converting physical samples to a volume. */
export interface GridVolumeOptions {
  /** Common units per physical meter. Omit to use the grid's middle latitude. */
  readonly elevationScale?: number;

  /** Keeps geographic samples on fixed map positions as the camera region changes. */
  readonly alignToMapGrid?: boolean;

  /** Maximum samples after geographic resampling. Checked before allocating output arrays. */
  readonly maxCells?: number;

  /** Full source XY bounds in source coordinates. Used when alignToMapGrid is enabled. */
  readonly sourceBounds?: GridBounds;
}

type GridGeometry = Pick<PreparedGrid, 'horizontal' | 'vertical' | 'dimensions'>;

/** Describes the full map extent without allocating resampling tables or scalar values. */
export function createGridVolumeGeometry(
  grid: GridGeometry,
  elevationScale?: number,
): VoxelGeometry {
  const vertical = getRegularVerticalAxis(grid.vertical);

  if (!vertical) {
    throw new Error(
      'Map view bounds require regular physical heights or explicit vertical sampling.',
    );
  }

  const edges = getGridEdges(grid);
  const [width, height] = grid.dimensions;
  const first = projectGridPoint(edges.x, edges.y, edges.crs);
  const last = projectGridPoint(edges.x + width * edges.dx, edges.y + height * edges.dy, edges.crs);
  const scale =
    elevationScale ??
    getGridElevationScale(
      edges.x + (width * edges.dx) / 2,
      edges.y + (height * edges.dy) / 2,
      edges.crs,
    );
  const geographic = edges.crs === 'EPSG:4326';
  const origin = geographic ? [Math.min(first[0], last[0]), Math.min(first[1], last[1])] : first;

  return {
    dimensions: grid.dimensions,
    origin: [origin[0] ?? 0, origin[1] ?? 0, vertical.origin * scale],
    spacing: [
      (geographic ? Math.abs(last[0] - first[0]) : last[0] - first[0]) / width,
      (geographic ? Math.abs(last[1] - first[1]) : last[1] - first[1]) / height,
      vertical.spacing * scale,
    ],
  };
}

/**
 * Builds display geometry without changing physical source coordinates.
 * A map volume uses the height scale at its middle latitude. Cells can use a scale for each row.
 * An explicit elevationScale keeps meters at the same map scale across camera
 * regions. Choosing a new middle-latitude scale for every cropped region would
 * make the same height grow or shrink as the camera pans. Display exaggeration
 * is applied later and never changes the source heights.
 */
export function createGridVolumeLayout(
  grid: GridGeometry,
  options: GridVolumeOptions = {},
): {
  geometry: VoxelGeometry;
  resampling: MercatorResamplingPlan | undefined;
} {
  const { elevationScale } = options;
  const vertical = getRegularVerticalAxis(grid.vertical);

  if (elevationScale !== undefined && (!Number.isFinite(elevationScale) || elevationScale <= 0)) {
    throw new Error('elevationScale must be positive and finite.');
  }

  if (!vertical) {
    throw new Error(
      'Volume rendering requires regular physical heights. Set sourceOptions.vertical to choose a regular meter grid or use cells for native intervals.',
    );
  }

  const edges = getGridEdges(grid);
  const [width, height] = grid.dimensions;

  if (edges.crs === 'EPSG:4326') {
    const sampled = createMercatorResampling(
      {
        affine: [edges.dx, 0, edges.x, 0, edges.dy, edges.y],
        arrayWidth: width,
        arrayHeight: height,
      },
      vertical,
      undefined,
      options,
    );

    const resampling =
      elevationScale === undefined
        ? sampled
        : {
            ...sampled,
            origin: [
              sampled.origin[0],
              sampled.origin[1],
              vertical.origin * elevationScale,
            ] as const,
            spacing: [
              sampled.spacing[0],
              sampled.spacing[1],
              vertical.spacing * elevationScale,
            ] as const,
          };
    const { dimensions, origin, spacing } = resampling;

    return { geometry: { dimensions, origin, spacing }, resampling };
  }

  return { geometry: createGridVolumeGeometry(grid, elevationScale), resampling: undefined };
}

/**
 * Converts prepared samples to the regular grid used for ray marching.
 * Geographic values are resampled onto Web Mercator.
 * Heights stay in physical meters in the input grid. Only output geometry uses display units.
 * Irregular heights need an explicit regular sampling axis during preparation.
 * Pass options.elevationScale to keep one common-units-per-meter scale across cropped views.
 */
export function prepareGridVolume(grid: PreparedGrid, options: GridVolumeOptions = {}): VoxelData {
  const { geometry, resampling } = createGridVolumeLayout(grid, options);

  if (!resampling) {
    return { ...geometry, values: grid.values };
  }

  const [width, height, depth] = grid.dimensions;

  return resampleVolumeFrame(
    { data: grid.values, shape: [depth, height, width], stride: [width * height, width, 1] },
    resampling,
    undefined,
    grid.readiness,
  );
}

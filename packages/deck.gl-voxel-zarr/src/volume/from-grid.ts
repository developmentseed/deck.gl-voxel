import type { VoxelData, VoxelGeometry } from 'deck.gl-voxel';
import type { PreparedGrid } from '../grid/types.js';
import { getRegularVerticalAxis } from '../grid/vertical.js';
import { getGridEdges, getGridElevationScale, projectGridPoint } from '../projection/grid.js';
import {
  createMercatorResampling,
  type MercatorResamplingPlan,
  resampleVolumeFrame,
} from '../projection/mercator-resampling.js';

type GridGeometry = Pick<PreparedGrid, 'horizontal' | 'vertical' | 'dimensions'>;

/**
 * Builds display geometry without changing the source's physical coordinates.
 * Map volumes use one vertical scale at the middle latitude. Cells can use a separate scale per row.
 * No display exaggeration is applied here.
 */
export function createGridVolumeLayout(grid: GridGeometry): {
  geometry: VoxelGeometry;
  resampling: MercatorResamplingPlan | undefined;
} {
  const vertical = getRegularVerticalAxis(grid.vertical);

  if (!vertical) {
    throw new Error(
      'Volume rendering requires regular physical heights. Set sourceOptions.vertical to choose a regular meter grid or use cells for native intervals.',
    );
  }

  const edges = getGridEdges(grid);
  const [width, height] = grid.dimensions;

  if (edges.crs === 'EPSG:4326') {
    const resampling = createMercatorResampling(
      {
        affine: [edges.dx, 0, edges.x, 0, edges.dy, edges.y],
        arrayWidth: width,
        arrayHeight: height,
      },
      vertical,
    );

    const { dimensions, origin, spacing } = resampling;

    return { geometry: { dimensions, origin, spacing }, resampling };
  }

  const first = projectGridPoint(edges.x, edges.y, edges.crs);
  const last = projectGridPoint(edges.x + width * edges.dx, edges.y + height * edges.dy, edges.crs);
  const scale = getGridElevationScale(
    edges.x + (width * edges.dx) / 2,
    edges.y + (height * edges.dy) / 2,
    edges.crs,
  );

  return {
    geometry: {
      dimensions: grid.dimensions,
      origin: [first[0], first[1], vertical.origin * scale],
      spacing: [
        (last[0] - first[0]) / width,
        (last[1] - first[1]) / height,
        vertical.spacing * scale,
      ],
    },
    resampling: undefined,
  };
}

/**
 * Converts a shared prepared grid to the regular grid used for ray marching.
 * Geographic XY samples are blended onto Web Mercator using the existing resampler.
 * Source heights remain physical meters in grid. Only the returned geometry uses display units.
 * Irregular native heights require an explicit regular sampling axis during preparation.
 */
export function prepareGridVolume(grid: PreparedGrid): VoxelData {
  const { geometry, resampling } = createGridVolumeLayout(grid);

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

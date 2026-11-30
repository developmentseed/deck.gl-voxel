import type { VoxelCellLayerProps } from './cells/types.js';
import type { RaymarchVoxelLayerProps, VoxelData } from './volume/types.js';

/** Three coordinates in X, Y, Z order. */
export type Vector3 = readonly [number, number, number];

/** Kept lower and upper XYZ fractions in grid-index direction from the origin, between 0 and 1. */
export type NormalizedClipBounds = readonly [number, number, number, number, number, number];

/** Grid bounds without scalar values, used for camera transforms and chunk selection */
export type VoxelGeometry = Pick<VoxelData, 'dimensions' | 'origin' | 'spacing'>;

/** Select cells with a prepared mesh, or volume and isosurface with a dense grid. */
export type VoxelLayerProps = RaymarchVoxelLayerProps | VoxelCellLayerProps;

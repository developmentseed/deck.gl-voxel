import type { VoxelGeometry } from '@developmentseed/deck.gl-voxel';
import type { GridViewReader } from '@developmentseed/deck.gl-voxel-zarr';

/** Gives the inspector access to the current camera and reader. The example owns both. */
export interface ChunkInspectorView {
  getReader(): Pick<GridViewReader, 'getDebugState'> | undefined;
  /** Uses exactly the placement and camera transforms supplied to the renderer. */
  getVolumeToClip(geometry: VoxelGeometry): readonly number[] | undefined;
  /** Display placement in the renderer's common space, including vertical exaggeration. */
  getVolumeToCommon(geometry: VoxelGeometry): readonly number[] | undefined;
  getViewport(): { x: number; y: number; width: number; height: number } | undefined;
  /**
   * Subscribes to camera, placement and source changes. The
   * returned function removes the listener.
   */
  subscribe(listener: () => void): () => void;
}

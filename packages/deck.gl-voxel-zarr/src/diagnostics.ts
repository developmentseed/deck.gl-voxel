import type { Vector3, VoxelGeometry } from '@developmentseed/deck.gl-voxel';

/** State of one logical chunk for the most recent foreground view. Counts refer to logical source chunks. */
export interface VoxelDebugChunk {
  readonly id: string;
  /** Contribution bounds in normalized output-grid coordinates, before the interpolation halo. */
  readonly min: Vector3;
  readonly max: Vector3;
  readonly selected: boolean;
  readonly priority: number;
  /** Ready means data is assembled in the view and may remain available after decoded-cache eviction. Cached means reused for this query. */
  readonly status: 'outside' | 'queued' | 'loading' | 'ready' | 'cached' | 'cancelled' | 'error';
  /** Optional source resolution and displayed contribution details for multiscale readers. */
  readonly details?: string;
  /** A completed read with no displayed native cells and no outline to draw. */
  readonly empty?: boolean;
}

/** Read-only loading diagnostics. CPU cache bytes exclude GPU resources and in-flight decoding. */
export interface VoxelDebugState {
  readonly frameIndex: number;
  readonly geometry: VoxelGeometry;
  readonly volumeToClip: readonly number[];
  readonly chunks: readonly VoxelDebugChunk[];
  readonly cacheBytes: number;
  readonly maxCacheBytes: number;
  readonly reusedView: boolean;
}

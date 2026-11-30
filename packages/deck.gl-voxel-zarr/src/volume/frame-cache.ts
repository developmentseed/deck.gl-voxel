import type { VoxelData } from 'deck.gl-voxel';
import { ChunkCache } from '../cache/chunk-cache.js';
import type { VolumeReader } from './types.js';

/** Caches whole frames when camera reads are unavailable */
export class FrameCache {
  private readonly cache: ChunkCache<number, VoxelData>;

  constructor(
    private readonly reader: VolumeReader,
    maxBytes: number,
    maxRequests = 6,
  ) {
    this.cache = new ChunkCache({
      maxBytes,
      maxRequests,
      load: (frameIndex, signal) => reader.readFrame(frameIndex, signal),
      byteLength: (volume) => volume.values.buffer.byteLength,
    });
  }

  /** Number of frames in the dataset. */
  get frameCount(): number {
    return this.reader.frameCount;
  }

  /** Whether every frame is ready to play from memory. */
  get isComplete(): boolean {
    return this.cache.size === this.frameCount;
  }

  /** Whether the frame is already in the cache */
  has(frameIndex: number): boolean {
    return this.cache.has(frameIndex);
  }

  /** Shares a frame read while allowing each caller to cancel its own wait */
  read(frameIndex: number, signal: AbortSignal): Promise<VoxelData> {
    return this.cache.read(frameIndex, signal);
  }
}

import type { Vector3, VoxelData } from 'deck.gl-voxel';
import { type Chunk, get } from 'zarrita';
import { ChunkCache } from '../cache/chunk-cache.js';
import { BACKGROUND_PRIORITY } from '../cache/request-priority.js';
import type { VoxelDebugChunk, VoxelDebugState } from '../diagnostics.js';
import { resampleVolumeFrame } from '../projection/mercator-resampling.js';
import { getChunkOutputRanges, selectVolumeChunks } from './selection.js';
import type {
  VolumeChunkSelection,
  VolumeViewOptions,
  VolumeViewSource,
  ZarrVolumeFrameSource,
} from './types.js';

const XYZ = [0, 1, 2] as const;
const PROGRESS_INTERVAL_MS = 50;

interface DebugView {
  frameIndex: number;
  chunks: Omit<VoxelDebugChunk, 'status'>[] | undefined;
  matrix: readonly number[];
  clip: readonly number[];
  cached: Set<string>;
  loaded: Set<string>;
  reusedView: boolean;
  failure: 'cancelled' | 'error' | undefined;
}

/**
 * Selects chunks for the camera and copies them into a full-sized grid
 * Unloaded cells stay NaN so the renderer can skip them without moving the loaded cells
 * Keeping one volume lets the renderer blend along each ray across chunk boundaries
 * Cached chunk views are copied so they do not retain larger shared buffers.
 */
export class VolumeViewReader {
  private readonly cache: ChunkCache<string, Chunk<'float32'>>;
  private readonly spatialAxisIndices: Vector3;
  private readonly chunkSize: Vector3;
  private disposed = false;
  private debug: DebugView | undefined;
  private lastView: { key: string; volume: VoxelData } | undefined;
  private readonly outputColumnRanges: readonly [number, number][];
  private readonly outputRowRanges: readonly [number, number][];

  constructor(private readonly source: VolumeViewSource) {
    this.spatialAxisIndices = [
      source.axes.indexOf('x'),
      source.axes.indexOf('y'),
      source.axes.indexOf('z'),
    ];
    const sizes = this.spatialAxisIndices.map((axis) => source.array.chunks[axis]);
    const [x, y, z] = sizes;
    if (
      x === undefined ||
      y === undefined ||
      z === undefined ||
      !sizes.every((value) => value !== undefined && Number.isSafeInteger(value) && value > 0)
    ) {
      throw new Error('Zarr chunks require positive XYZ dimensions.');
    }
    this.chunkSize = [x, y, z];
    this.outputColumnRanges = getChunkOutputRanges(
      source.resampling?.columns,
      source.dimensions[0],
      x,
    );
    this.outputRowRanges = getChunkOutputRanges(source.resampling?.rows, source.dimensions[1], y);
    this.cache = new ChunkCache({
      maxBytes: source.maxCacheBytes,
      maxRequests: source.maxRequests,
      load: async (key, signal) => {
        const chunk = await source.array.getChunk(key.split(',').map(Number), { signal });
        signal.throwIfAborted();
        return chunk.data.byteLength === chunk.data.buffer.byteLength
          ? chunk
          : { ...chunk, data: chunk.data.slice() };
      },
      byteLength: (chunk) => chunk.data.byteLength,
    });
  }

  /** Inspects the latest foreground query without starting reads or changing cache priority. */
  getDebugState(): VoxelDebugState | undefined {
    const debug = this.debug;
    if (!debug) {
      return undefined;
    }
    if (!debug.chunks) {
      debug.chunks = [];
      this.selectChunks(debug.frameIndex, debug.matrix, debug.clip, debug.chunks);
    }
    return {
      frameIndex: debug.frameIndex,
      geometry: this.source.geometry,
      volumeToClip: debug.matrix,
      cacheBytes: this.cache.byteLength,
      maxCacheBytes: this.source.maxCacheBytes,
      reusedView: debug.reusedView,
      chunks: debug.chunks.map((chunk) => {
        const status = this.cache.getStatus(chunk.id);
        return {
          ...chunk,
          status: !chunk.selected
            ? 'outside'
            : debug.cached.has(chunk.id)
              ? 'cached'
              : debug.loaded.has(chunk.id)
                ? 'ready'
                : (debug.failure ??
                  (status === 'missing' ? 'queued' : status === 'cached' ? 'ready' : status)),
        };
      }),
    };
  }

  /** Clears cached chunks and cancels this reader's pending reads */
  dispose(): void {
    this.disposed = true;
    this.lastView = undefined;
    this.debug = undefined;
    this.cache.clear();
  }

  /**
   * Loads chunks overlapping the camera and clip bounds, reusing cached chunks first
   * Each progress callback receives its own values array, which later reads do not change
   * Progress snapshots are spaced by at least PROGRESS_INTERVAL_MS to limit full-grid copies
   * The returned promise resolves with the completed selection, including NaN outside it
   * @param kind - Whole-frame reads keep foreground priority without replacing camera diagnostics
   */
  async readView(
    frameIndex: number,
    options: VolumeViewOptions,
    kind: 'view' | 'frame' = 'view',
  ): Promise<VoxelData> {
    const { signal, volumeToClip } = options;
    signal.throwIfAborted();
    if (this.disposed) {
      throw new Error('The Zarr reader has been disposed.');
    }
    if (
      !Number.isSafeInteger(frameIndex) ||
      frameIndex < 0 ||
      frameIndex >= this.source.frameCount
    ) {
      throw new Error('Time index is outside the Zarr field.');
    }
    if (volumeToClip.length !== 16 || !Array.from(volumeToClip).every(Number.isFinite)) {
      throw new Error('volumeToClip must contain sixteen finite values.');
    }
    const clip = options.clipBounds ?? [0, 0, 0, 1, 1, 1];
    if (
      clip.length !== 6 ||
      !Array.from(clip).every((value) => Number.isFinite(value) && value >= 0 && value <= 1) ||
      XYZ.some((axis) => clip[axis] > (clip[axis + 3] ?? 1))
    ) {
      throw new Error('View clipBounds must be ordered normalized bounds.');
    }
    const debug: DebugView | undefined =
      kind === 'view' && (options.priority ?? 0) < BACKGROUND_PRIORITY
        ? {
            frameIndex: frameIndex,
            chunks: undefined,
            matrix: Array.from(volumeToClip),
            clip: Array.from(clip),
            cached: new Set<string>(),
            loaded: new Set<string>(),
            reusedView: false,
            failure: undefined,
          }
        : undefined;
    const chunkSelections = this.selectChunks(frameIndex, volumeToClip, clip);
    if (debug) {
      for (const chunkSelection of chunkSelections) {
        if (this.cache.has(chunkSelection.key)) {
          debug.cached.add(chunkSelection.key);
        }
      }
      this.debug = debug;
    }
    const key = `${frameIndex}:${chunkSelections
      .map((chunkSelection) => chunkSelection.key)
      .sort()
      .join(';')}`;
    if (this.lastView?.key === key) {
      if (debug) {
        debug.reusedView = true;
        for (const chunkSelection of chunkSelections) {
          debug.loaded.add(chunkSelection.key);
        }
      }
      return this.lastView.volume;
    }
    const [width, height, depth] = this.source.dimensions;
    const values = new Float32Array(width * height * depth).fill(Number.NaN);
    const loadedMask = this.source.resampling ? new Uint8Array(values.length) : undefined;
    const snapshot = (): VoxelData =>
      this.source.resampling
        ? resampleVolumeFrame(
            { data: values, shape: [depth, height, width], stride: [width * height, width, 1] },
            this.source.resampling,
            this.source.noDataValue,
            loadedMask,
          )
        : {
            ...this.source.geometry,
            values: values.slice(),
            ...(this.source.noDataValue !== undefined && { noDataValue: this.source.noDataValue }),
          };
    const work = new AbortController();
    const readSignal = AbortSignal.any([signal, work.signal]);
    let lastPublish = Number.NEGATIVE_INFINITY;
    const load = async (chunkSelection: VolumeChunkSelection): Promise<void> => {
      const chunk = await this.cache.read(
        chunkSelection.key,
        readSignal,
        (options.priority ?? 0) + chunkSelection.priority,
      );
      readSignal.throwIfAborted();
      this.copyChunkToGrid(chunk, chunkSelection, frameIndex, values, loadedMask);
      debug?.loaded.add(chunkSelection.key);
    };
    const publish = (): void => {
      if (options.onProgress) {
        options.onProgress(snapshot());
        lastPublish = performance.now();
      }
    };
    try {
      const cached = chunkSelections.filter((chunkSelection) => this.cache.has(chunkSelection.key));
      const missing = chunkSelections.filter(
        (chunkSelection) => !this.cache.has(chunkSelection.key),
      );
      await Promise.all(cached.map(load));
      readSignal.throwIfAborted();
      if (cached.length > 0 && missing.length > 0) {
        publish();
      }
      await Promise.all(
        missing.map(async (chunkSelection) => {
          await load(chunkSelection);
          if (performance.now() - lastPublish >= PROGRESS_INTERVAL_MS) {
            publish();
          }
        }),
      );
      readSignal.throwIfAborted();
      const volume = snapshot();
      if ((options.priority ?? 0) < BACKGROUND_PRIORITY) {
        this.lastView = { key, volume };
      }
      return volume;
    } catch (error) {
      if (debug) {
        debug.failure = signal.aborted ? 'cancelled' : 'error';
      }
      work.abort();
      throw error;
    }
  }

  private selectChunks(
    frameIndex: number,
    matrix: readonly number[],
    clip: readonly number[],
    debug?: Omit<VoxelDebugChunk, 'status'>[],
  ): VolumeChunkSelection[] {
    return selectVolumeChunks(
      {
        dimensions: this.source.dimensions,
        axes: this.source.axes,
        chunks: this.source.array.chunks,
        fixedDimensionIndices: this.source.fixedDimensionIndices,
        spatialAxisIndices: this.spatialAxisIndices,
        chunkSize: this.chunkSize,
        outputColumnRanges: this.outputColumnRanges,
        outputRowRanges: this.outputRowRanges,
      },
      frameIndex,
      matrix,
      clip,
      debug,
    );
  }

  private copyChunkToGrid(
    chunk: Chunk<'float32'>,
    chunkSelection: VolumeChunkSelection,
    frameIndex: number,
    values: Float32Array,
    loadedMask: Uint8Array | undefined,
  ): void {
    const { axes, array, fixedDimensionIndices, dimensions } = this.source;
    if (chunk.stride.length !== axes.length) {
      throw new Error('Decoded Zarr chunk has an unexpected rank.');
    }
    const fixedDimensionOffset = axes.reduce((offset, axis, dimension) => {
      const size = array.chunks[dimension];
      const stride = chunk.stride[dimension];
      if (size === undefined || stride === undefined) {
        throw new Error('Decoded Zarr chunk is missing a dimension.');
      }
      const value =
        axis === 'time' ? frameIndex : axis === null ? (fixedDimensionIndices[dimension] ?? 0) : 0;
      return offset + (value % size) * stride;
    }, 0);
    const strides = this.spatialAxisIndices.map((axis) => chunk.stride[axis]);
    const [strideX, strideY, strideZ] = strides;
    if (strideX === undefined || strideY === undefined || strideZ === undefined) {
      throw new Error('Decoded Zarr chunk is missing spatial strides.');
    }
    for (let z = chunkSelection.start[2]; z < chunkSelection.end[2]; z++) {
      for (let y = chunkSelection.start[1]; y < chunkSelection.end[1]; y++) {
        for (let x = chunkSelection.start[0]; x < chunkSelection.end[0]; x++) {
          const offset =
            fixedDimensionOffset +
            (x - chunkSelection.start[0]) * strideX +
            (y - chunkSelection.start[1]) * strideY +
            (z - chunkSelection.start[2]) * strideZ;
          const target = x + dimensions[0] * (y + dimensions[1] * z);
          values[target] = chunk.data[offset] ?? Number.NaN;
          if (loadedMask) {
            loadedMask[target] = 1;
          }
        }
      }
    }
  }
}

/** Reads one complete Zarr frame without using the camera reader's decoded-chunk cache. */
export async function readZarrVolumeFrame(
  source: ZarrVolumeFrameSource,
  frameIndex: number,
  signal?: AbortSignal,
): Promise<VoxelData> {
  const {
    array,
    axes,
    dimensions,
    frameCount,
    fixedDimensionIndices,
    resampling,
    layout,
    noDataValue,
  } = source;
  const [width, height, depth] = dimensions;
  const spatialAxisRoles = axes.filter((axis) => axis !== 'time' && axis !== null);
  const xAxis = spatialAxisRoles.indexOf('x');
  const yAxis = spatialAxisRoles.indexOf('y');
  const zAxis = spatialAxisRoles.indexOf('z');
  if (!Number.isSafeInteger(frameIndex) || frameIndex < 0 || frameIndex >= frameCount) {
    throw new Error('Time index is outside the Zarr field.');
  }

  signal?.throwIfAborted();

  const selectors = axes.map((axis, dimension) =>
    axis === 'time' ? frameIndex : axis === null ? (fixedDimensionIndices[dimension] ?? 0) : null,
  );
  const frame = await get(array, selectors, signal ? { signal: signal } : {});
  const strideZ = frame.stride[zAxis];
  const strideY = frame.stride[yAxis];
  const strideX = frame.stride[xAxis];

  signal?.throwIfAborted();

  if (strideZ === undefined || strideY === undefined || strideX === undefined) {
    throw new Error('Decoded Zarr frame does not have three spatial axes.');
  }

  const normalized: Chunk<'float32'> = {
    data: frame.data,
    shape: [depth, height, width],
    stride: [strideZ, strideY, strideX],
  };

  if (resampling) {
    return resampleVolumeFrame(normalized, resampling, noDataValue);
  }

  return {
    values: copyToGridOrder(normalized, dimensions),
    dimensions,
    ...(layout && { origin: layout.origin, spacing: layout.spacing }),
    ...(noDataValue !== undefined && { noDataValue }),
  };
}

/**
 * Arranges the flat array so adjacent entries move along X. Reuses an array already in that order.
 * @param frame - Decoded frame. A stride is how far to advance in the array to move one cell
 * along an axis. If X changes fastest and there are 64 X cells, the Y stride is 64.
 * @param dimensions - Cell counts in X, Y, Z order.
 * @returns The decoded values in grid order.
 */
function copyToGridOrder(frame: Chunk<'float32'>, [width, height, depth]: Vector3): Float32Array {
  const [strideZ = 0, strideY = 0, strideX = 0] = frame.stride;

  if (strideX === 1 && strideY === width && strideZ === width * height) {
    return frame.data;
  }

  const values = new Float32Array(width * height * depth);

  for (let z = 0; z < depth; z++) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        values[x + width * (y + height * z)] =
          frame.data[x * strideX + y * strideY + z * strideZ] ?? Number.NaN;
      }
    }
  }

  return values;
}

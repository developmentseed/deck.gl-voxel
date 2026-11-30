import { createMercatorResampling } from '../projection/mercator-resampling.js';
import { DEFAULT_MAX_CELLS } from './limits.js';
import { VolumeViewReader } from './reader.js';
import type { ChunkedVolumeReaderOptions, VolumeReader } from './types.js';

export type { ChunkedVolumeReaderOptions } from './types.js';

/**
 * Creates a reader that loads custom chunks for the current view
 * Call dispose when the reader is no longer needed to cancel reads and run options.dispose
 * maxCells limits both the full grid and each padded chunk before any reads start
 * @throws If geometry, frame count or cache limits are invalid, or either cell count exceeds the cap
 */
export function createChunkedVolumeReader(options: ChunkedVolumeReaderOptions): VolumeReader {
  const { dimensions, origin = [0, 0, 0], spacing = [1, 1, 1] } = options.geometry;
  const maxCells = options.maxCells ?? DEFAULT_MAX_CELLS;
  if (!Number.isSafeInteger(maxCells) || maxCells < 1) {
    throw new Error('maxCells must be a positive safe integer.');
  }
  const [chunkWidth, chunkHeight, chunkDepth] = options.chunkDimensions;
  const cellCount = dimensions.reduce((size, count) => size * count, 1);
  const chunkCellCount = chunkWidth * chunkHeight * chunkDepth;
  if (
    dimensions.length !== 3 ||
    options.chunkDimensions.length !== 3 ||
    ![...dimensions, chunkWidth, chunkHeight, chunkDepth, options.frameCount].every(
      (size) => Number.isSafeInteger(size) && size > 0,
    ) ||
    !Number.isSafeInteger(cellCount) ||
    cellCount > maxCells ||
    !Number.isSafeInteger(chunkCellCount) ||
    chunkCellCount > maxCells ||
    origin.length !== 3 ||
    spacing.length !== 3 ||
    !origin.every(Number.isFinite) ||
    !spacing.every((value) => Number.isFinite(value) && value !== 0)
  ) {
    throw new Error(
      `Chunked volume requires valid geometry, positive dimensions and grid and chunk cell counts no greater than maxCells (${maxCells}).`,
    );
  }
  const resampling = options.geographic
    ? createMercatorResampling(
        {
          affine: [spacing[0], 0, origin[0], 0, spacing[1], origin[1]],
          arrayWidth: dimensions[0],
          arrayHeight: dimensions[1],
        },
        { count: dimensions[2], origin: origin[2], spacing: spacing[2] },
      )
    : undefined;
  const geometry = resampling
    ? { dimensions: resampling.dimensions, origin: resampling.origin, spacing: resampling.spacing }
    : options.geometry;
  const viewReader = new VolumeViewReader({
    array: {
      chunks: [1, chunkDepth, chunkHeight, chunkWidth],
      async getChunk(coordinates, request) {
        const [frameIndex, z, y, x] = coordinates;
        if (frameIndex === undefined || x === undefined || y === undefined || z === undefined) {
          throw new Error('Derived chunk requires frame and XYZ coordinates.');
        }
        const signal = request?.signal ?? new AbortController().signal;
        const data = await options.readChunk(frameIndex, [x, y, z], signal);
        signal.throwIfAborted();
        if (!(data instanceof Float32Array) || data.length !== chunkCellCount) {
          throw new Error('Derived chunk values must match chunkDimensions.');
        }
        return {
          data,
          shape: [1, chunkDepth, chunkHeight, chunkWidth],
          stride: [chunkCellCount, chunkWidth * chunkHeight, chunkWidth, 1],
        };
      },
    },
    axes: ['time', 'z', 'y', 'x'],
    dimensions,
    geometry,
    frameCount: options.frameCount,
    fixedDimensionIndices: {},
    resampling,
    noDataValue: undefined,
    maxCacheBytes: options.maxCacheBytes ?? 64 * 1024 * 1024,
    maxRequests: options.maxRequests ?? 6,
  });
  let disposed = false;
  return {
    geometry,
    frameCount: options.frameCount,
    getDebugState: () => viewReader.getDebugState(),
    readView: (frameIndex, query) => viewReader.readView(frameIndex, query),
    readFrame: (frameIndex, signal = new AbortController().signal) =>
      viewReader.readView(
        frameIndex,
        {
          volumeToClip: [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, -1, -1, -1, 1],
          signal,
        },
        'frame',
      ),
    dispose() {
      if (!disposed) {
        disposed = true;
        viewReader.dispose();
        options.dispose?.();
      }
    },
  };
}

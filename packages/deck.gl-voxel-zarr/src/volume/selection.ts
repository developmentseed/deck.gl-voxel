import { Matrix4 } from '@math.gl/core';
import type { Vector3 } from 'deck.gl-voxel';
import { MAX_VISIBLE_READ_PRIORITY } from '../cache/request-priority.js';
import type { VoxelDebugChunk } from '../diagnostics.js';
import type { MercatorResamplingPlan } from '../projection/mercator-resampling.js';
import type { VolumeChunkSelection, VolumeSelectionSource } from './types.js';

const XYZ = [0, 1, 2] as const;

/**
 * Skips a box only when all eight corners are outside the same camera boundary
 * A box crossing a boundary stays selected, even if some of it is off screen
 */
export function volumeBoxVisible(min: Vector3, max: Vector3, matrix: readonly number[]): boolean {
  const transform = matrix instanceof Matrix4 ? matrix : new Matrix4(matrix);
  const corners: ArrayLike<number>[] = [];
  for (const x of [min[0], max[0]]) {
    for (const y of [min[1], max[1]]) {
      for (const z of [min[2], max[2]]) {
        corners.push(transform.transform([x, y, z, 1]));
      }
    }
  }
  return !XYZ.some((axis) =>
    [-1, 1].some((sign) => corners.every((point) => sign * (point[axis] ?? 0) > (point[3] ?? 0))),
  );
}

/** Maps each source chunk to the normalized output interval it can affect after resampling. */
export function getChunkOutputRanges(
  samples: MercatorResamplingPlan['columns'] | undefined,
  count: number,
  chunkSize: number,
): [number, number][] {
  const ranges: [number, number][] = Array.from(
    { length: Math.ceil(count / chunkSize) },
    (_, index) =>
      samples
        ? [1, 0]
        : [(index * chunkSize) / count, Math.min(count, (index + 1) * chunkSize) / count],
  );
  if (samples) {
    for (const [index, sample] of samples.entries()) {
      for (const neighbor of [0, 1] as const) {
        if ((neighbor === 0 && sample[2] === 1) || (neighbor === 1 && sample[2] === 0)) {
          continue;
        }
        const range = ranges[Math.floor(sample[neighbor] / chunkSize)];
        if (range) {
          range[0] = Math.min(range[0], index / count);
          range[1] = Math.max(range[1], (index + 1) / count);
        }
      }
    }
  }
  return ranges;
}

/** Keeps one neighboring source cell around each chunk for interpolation at its edges. */
export function selectVolumeChunks(
  source: VolumeSelectionSource,
  frameIndex: number,
  matrix: readonly number[],
  clip: readonly number[],
  debug?: Omit<VoxelDebugChunk, 'status'>[],
): VolumeChunkSelection[] {
  const transform = new Matrix4(matrix);
  const {
    dimensions,
    axes,
    chunks,
    fixedDimensionIndices,
    spatialAxisIndices,
    chunkSize,
    outputColumnRanges,
    outputRowRanges,
  } = source;
  const [width, height, depth] = dimensions;
  const fixedCoordinates = axes.map((axis, dimension) =>
    axis === 'time' ? frameIndex : axis === null ? (fixedDimensionIndices[dimension] ?? 0) : 0,
  );
  const result: VolumeChunkSelection[] = [];
  if (XYZ.some((axis) => clip[axis] === clip[axis + 3])) {
    return result;
  }
  for (let z = 0; z < depth; z += chunkSize[2]) {
    for (let y = 0; y < height; y += chunkSize[1]) {
      for (let x = 0; x < width; x += chunkSize[0]) {
        const start: Vector3 = [x, y, z];
        const end: Vector3 = [
          Math.min(width, x + chunkSize[0]),
          Math.min(height, y + chunkSize[1]),
          Math.min(depth, z + chunkSize[2]),
        ];
        const columnRange = outputColumnRanges[Math.floor(x / chunkSize[0])];
        const rowRange = outputRowRanges[Math.floor(y / chunkSize[1])];
        if (!columnRange || !rowRange) {
          throw new Error('Chunk geometry does not match the volume.');
        }
        if (columnRange[0] >= columnRange[1] || rowRange[0] >= rowRange[1]) {
          continue;
        }
        const min: Vector3 = [
          columnRange[0] - 1 / width,
          rowRange[0] - 1 / height,
          (z - 1) / depth,
        ];
        const max: Vector3 = [
          columnRange[1] + 1 / width,
          rowRange[1] + 1 / height,
          (end[2] + 1) / depth,
        ];
        const selected =
          !XYZ.some((axis) => max[axis] < (clip[axis] ?? 0) || min[axis] > (clip[axis + 3] ?? 1)) &&
          volumeBoxVisible(min, max, transform);
        if (!selected && !debug) {
          continue;
        }
        const chunkCoordinates = fixedCoordinates.map((value, dimension) =>
          Math.floor(value / (chunks[dimension] ?? 1)),
        );
        for (const position of XYZ) {
          chunkCoordinates[spatialAxisIndices[position]] = Math.floor(
            start[position] / chunkSize[position],
          );
        }
        const center: Vector3 = [
          (min[0] + max[0]) / 2,
          (min[1] + max[1]) / 2,
          (min[2] + max[2]) / 2,
        ];
        const projected = transform.transform([...center, 1]);
        const distance =
          Math.hypot(projected[0] ?? 0, projected[1] ?? 0) / (Math.abs(projected[3] ?? 0) || 1);
        const key = chunkCoordinates.join(',');
        const priority = Math.min(MAX_VISIBLE_READ_PRIORITY, distance);
        debug?.push({
          id: key,
          min: [columnRange[0], rowRange[0], z / depth],
          max: [columnRange[1], rowRange[1], end[2] / depth],
          selected,
          priority,
        });
        if (selected) {
          result.push({ key, coordinates: chunkCoordinates, start, end, priority });
        }
      }
    }
  }
  return result.sort((left, right) => left.priority - right.priority);
}

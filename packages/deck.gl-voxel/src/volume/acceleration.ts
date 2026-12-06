import type { Vector3 } from '../types.js';

/** Cells along each edge of a summary block. Larger blocks need fewer summaries but allow fewer jumps. */
export const SCALAR_BLOCK_SIZE = 8;

/** Coarse-level groups write four blocks per axis, or 64 blocks in total. Shared with the GPU dispatch. */
export const COARSE_BOUNDS_WORKGROUP_SIZE = 4;

/** Each block stores four float32 numbers: minimum, maximum, all-cells-valid, and one unused slot. */
const BYTES_PER_BLOCK = 4 * Float32Array.BYTES_PER_ELEMENT;

/** RGBA8 stores red, green, blue, and alpha as four consecutive bytes. */
const BYTES_PER_COLOR = 4;

/** Alpha is the fourth byte of each RGBA8 color, after red, green, and blue. */
const ALPHA_BYTE_OFFSET = 3;

/**
 * Sizes the small texture used to skip blocks of scalar cells.
 * Each coarser mip level combines 2 × 2 × 2 blocks from the level below it.
 * Power-of-two padding keeps odd edge blocks from being dropped during this reduction.
 *
 * @param dimensions - Cell counts in the original scalar grid.
 * @returns Block counts at the finest level, the number of levels, and their total bytes.
 */
export function getScalarBoundsLayout(dimensions: Vector3): {
  dimensions: Vector3;
  mipLevels: number;
  byteLength: number;
} {
  const paddedBlockCount = (count: number): number =>
    2 ** Math.ceil(Math.log2(Math.ceil(count / SCALAR_BLOCK_SIZE)));
  const blockDimensions: Vector3 = [
    paddedBlockCount(dimensions[0]),
    paddedBlockCount(dimensions[1]),
    paddedBlockCount(dimensions[2]),
  ];
  const mipLevels = Math.log2(Math.max(...blockDimensions)) + 1;
  let byteLength = 0;

  for (let level = 0; level < mipLevels; level++) {
    byteLength +=
      Math.max(1, blockDimensions[0] >> level) *
      Math.max(1, blockDimensions[1] >> level) *
      Math.max(1, blockDimensions[2] >> level) *
      BYTES_PER_BLOCK;
  }

  return { dimensions: blockDimensions, mipLevels, byteLength };
}

/**
 * Builds rows containing the largest alpha over runs of 1, 2, 4, 8, ... color entries.
 * The shader covers any value interval with two overlapping runs. It can then prove
 * an interval transparent even when the color ramp contains isolated opacity peaks.
 *
 * @param transfer - A validated RGBA8 color table with at least two entries.
 * @returns Alpha bytes laid out as a 2D texture, with one run length per row.
 */
export function createOpacityRangeTable(transfer: Uint8Array): {
  values: Uint8Array;
  width: number;
  height: number;
} {
  const width = transfer.length / BYTES_PER_COLOR;
  const height = Math.floor(Math.log2(width)) + 1;
  const values = new Uint8Array(width * height);

  for (let index = 0; index < width; index++) {
    values[index] = transfer[index * BYTES_PER_COLOR + ALPHA_BYTE_OFFSET] ?? 0;
  }

  for (let level = 1; level < height; level++) {
    const previousRow = (level - 1) * width;
    const halfRun = 2 ** (level - 1);

    for (let index = 0; index < width; index++) {
      values[level * width + index] = Math.max(
        values[previousRow + index] ?? 0,
        values[previousRow + Math.min(width - 1, index + halfRun)] ?? 0,
      );
    }
  }

  return { values, width, height };
}

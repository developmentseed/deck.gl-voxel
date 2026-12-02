import { cellValue, cellVerticalEdge } from './grid.js';
import { CELL_RUN_OFFSETS, CELL_RUN_STRIDE } from './run-layout.js';
import type { CellGrid, CellMesh } from './types.js';

/** Splits expensive preparation into short tasks, including a fallback for browsers without scheduler.yield. */
async function yieldTask(): Promise<void> {
  const host = globalThis as typeof globalThis & { scheduler?: { yield(): Promise<void> } };
  if (host.scheduler?.yield) {
    await host.scheduler.yield();
  } else {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

/**
 * Merges adjacent vertical cells with the same display bin. No native gap is bridged.
 * Preparation yields between rows. Camera movement does not affect the result.
 * Sparse grids keep only finite values with their sorted indices, preserving exact samples and zero values.
 * Keep the returned mesh and its arrays unchanged so layers can reuse their cached attributes.
 * @param binCount - Number of equally sized display bins over valueRange, independent of category visibility.
 */
export async function prepareCellMesh(
  grid: CellGrid,
  binCount: number,
  valueRange: readonly [number, number],
  signal?: AbortSignal,
): Promise<CellMesh> {
  const [w, h, depth] = grid.dimensions;
  if (
    !Number.isInteger(binCount) ||
    binCount < 1 ||
    binCount > 32 ||
    !Number.isSafeInteger(grid.valueResolutionScale) ||
    grid.valueResolutionScale < 1 ||
    !valueRange.every(Number.isFinite) ||
    valueRange[1] <= valueRange[0] ||
    !grid.dimensions.every((n) => Number.isSafeInteger(n) && n > 0) ||
    grid.validity.length !==
      (grid.validityIsBitPacked ? Math.ceil((w * h * depth) / 8) : w * h * depth) ||
    (grid.verticalBounds !== undefined &&
      grid.verticalBounds.values.length !==
        2 * (grid.verticalBounds.layout === 'axis' ? depth : w * h * depth)) ||
    grid.ground.length !== w * h ||
    grid.elevationScales.length !== h ||
    !grid.origin.every(Number.isFinite) ||
    !grid.spacing.every((n) => Number.isFinite(n) && n !== 0) ||
    !grid.elevationScales.every((n) => Number.isFinite(n) && n > 0) ||
    grid.values.length !==
      (grid.valueIndices?.length ?? grid.valueDimensions.reduce((a, b) => a * b, 1))
  ) {
    throw new Error('Invalid opaque cell grid or display bins.');
  }
  const blocks: Float32Array[] = [];
  const blockSize = 8192 * CELL_RUN_STRIDE;
  let block = new Float32Array(blockSize),
    used = 0,
    count = 0;
  const appendRun = (
    x: number,
    y: number,
    start: number,
    end: number,
    ground: number,
    bin: number,
  ) => {
    if (used === block.length) {
      blocks.push(block);
      block = new Float32Array(blockSize);
      used = 0;
    }
    block[used + CELL_RUN_OFFSETS.x] = x * grid.spacing[0];
    block[used + CELL_RUN_OFFSETS.y] = y * grid.spacing[1];
    block[used + CELL_RUN_OFFSETS.zStart] = start;
    block[used + CELL_RUN_OFFSETS.zEnd] = end;
    block[used + CELL_RUN_OFFSETS.ground] = ground;
    block[used + CELL_RUN_OFFSETS.bin] = bin;
    block[used + CELL_RUN_OFFSETS.elevationScale] = grid.elevationScales[y] ?? 0;
    block[used + CELL_RUN_OFFSETS.reserved] = 0;
    used += CELL_RUN_STRIDE;
    count++;
  };
  let deadline = performance.now() + 8;
  for (let y = 0; y < h; y++) {
    signal?.throwIfAborted();
    for (let x = 0; x < w; x++) {
      const ground = grid.ground[x + w * y] ?? Number.NaN;
      if (!Number.isFinite(ground)) {
        continue;
      }
      let previous = -1;
      let runStart = Number.NaN;
      let runEnd = Number.NaN;

      for (let z = 0; z <= depth; z++) {
        const start = cellVerticalEdge(grid, x, y, z, false);
        const end = cellVerticalEdge(grid, x, y, z, true);
        const value = cellValue(grid, x, y, z);
        const valid =
          Number.isFinite(value) && Number.isFinite(start) && Number.isFinite(end) && start !== end;
        const bin = valid
          ? Math.max(
              0,
              Math.min(
                binCount - 1,
                Math.floor(((value - valueRange[0]) / (valueRange[1] - valueRange[0])) * binCount),
              ),
            )
          : -1;
        const contiguous = start === runEnd;

        if (bin !== previous || !contiguous) {
          if (previous >= 0) {
            appendRun(x, y, runStart, runEnd, ground, previous);
          }

          previous = bin;
          runStart = start;
        }

        runEnd = end;
      }
    }
    if (performance.now() > deadline) {
      await yieldTask();
      deadline = performance.now() + 8;
    }
  }
  const instances = new Float32Array(count * CELL_RUN_STRIDE);
  let offset = 0;
  for (const entry of blocks) {
    instances.set(entry, offset);
    offset += entry.length;
  }
  instances.set(block.subarray(0, used), offset);
  const retained = await compactCellValues(grid, signal);
  return {
    grid: retained,
    binCount,
    instances,
    count,
    bytes:
      instances.byteLength +
      retained.values.byteLength +
      (retained.valueIndices?.byteLength ?? 0) +
      grid.validity.byteLength +
      grid.ground.byteLength +
      grid.elevationScales.byteLength +
      (grid.verticalBounds?.values.byteLength ?? 0),
  };
}

/**
 * Keeps dense inputs unchanged unless two sparse typed arrays would use less memory.
 * Count first so dense grids do not allocate temporary JavaScript arrays for every sample.
 * Already compacted grids keep their original arrays and index mapping.
 */
async function compactCellValues(grid: CellGrid, signal?: AbortSignal): Promise<CellGrid> {
  if (grid.valueIndices) {
    return grid;
  }
  let finiteCount = 0;
  let deadline = performance.now() + 8;
  for (let i = 0; i < grid.values.length; i++) {
    if (Number.isFinite(grid.values[i])) {
      finiteCount++;
    }
    if ((i & 65535) === 0 && performance.now() > deadline) {
      signal?.throwIfAborted();
      await yieldTask();
      deadline = performance.now() + 8;
    }
  }
  if (finiteCount * 2 >= grid.values.length) {
    return grid;
  }
  const values = new Float32Array(finiteCount);
  const valueIndices = new Uint32Array(finiteCount);
  let target = 0;
  for (let i = 0; i < grid.values.length; i++) {
    const value = grid.values[i] ?? Number.NaN;
    if (Number.isFinite(value)) {
      values[target] = value;
      valueIndices[target] = i;
      target++;
    }
    if ((i & 65535) === 0 && performance.now() > deadline) {
      signal?.throwIfAborted();
      await yieldTask();
      deadline = performance.now() + 8;
    }
  }
  return { ...grid, values, valueIndices };
}

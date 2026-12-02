import type { Vector3 } from 'deck.gl-voxel';
import type { FieldMetadata } from '../zarr/field-metadata.js';
import { readGridGeometry } from './geometry.js';
import { readGridArray } from './read.js';
import {
  type GridReadRegion,
  GridSampleStatus,
  type PreparedGrid,
  type PrepareGridOptions,
} from './types.js';
import { createRegularVerticalCoordinates, resampleVerticalSamples } from './vertical.js';

const PROGRESS_INTERVAL_MS = 50;
const SPATIAL_ROLES = ['x', 'y', 'z'] as const;
// Keep source layouts with tiny chunks from creating unbounded JavaScript work queues.
const MAX_CHUNK_JOBS = 65536;
const PREPARATION_CONCURRENCY = 8;

/**
 * Prepares a bounded field region for either renderer without creating meshes or display coordinates.
 * Values are unpacked into owned float32 arrays. Scientific missing values become NaN.
 * Values outside the finite float32 range are also marked missing.
 * Horizontal coordinates stay in the source CRS and vertical coordinates use positive-up meters.
 * Native irregular heights and intervals are preserved unless regular vertical sampling is requested.
 * Interval bounds currently require a one-dimensional stored coordinate.
 * The supplied source cache remains caller-owned. Preparation never disposes it.
 * Requests are limited to 65536 native chunk jobs to bound planning work.
 * Progress snapshots own their values and readiness arrays and share immutable coordinate arrays.
 * @throws If placement or selections or physical coordinates are unsupported or allocation limits are exceeded.
 * @throws If a read fails or is cancelled. Already completed snapshots remain unchanged.
 */
export async function prepareFieldGrid(
  field: FieldMetadata,
  options: PrepareGridOptions,
): Promise<PreparedGrid> {
  const work = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, work.signal]) : work.signal;

  try {
    const { context, dimensions, sourceDimensions, horizontal, vertical } = await readGridGeometry(
      field,
      { ...options, signal },
    );
    const request = context.options;
    const { start, end } = request.region;
    const { step, selection } = context;
    const target = request.vertical;
    const array = field.array;
    const axes = field.dimensions.map((dimension) => dimension.role);
    const sourceCount = sourceDimensions.reduce((count, size) => count * size, 1);

    if (!array.is('number')) {
      throw new Error('Grid preparation requires numeric scalar data.');
    }

    const values = new Float32Array(sourceCount).fill(Number.NaN);
    const readiness = new Uint8Array(sourceCount);
    const planeSize = sourceDimensions[0] * sourceDimensions[1];

    for (let index = 0; index < sourceCount; index++) {
      const coordinate =
        vertical.centers[vertical.layout === 'axis' ? Math.floor(index / planeSize) : index];

      if (!Number.isFinite(coordinate)) {
        readiness[index] = GridSampleStatus.Missing;
      }
    }

    const outputVertical = target ? createRegularVerticalCoordinates(target) : vertical;
    let lastPublish = Number.NEGATIVE_INFINITY;
    const result = (snapshot: boolean): PreparedGrid => {
      const sampled = target
        ? resampleVerticalSamples(
            { values, readiness, vertical },
            planeSize,
            sourceDimensions[2],
            target,
            outputVertical,
          )
        : { values, readiness, vertical };

      return {
        field,
        region: request.region,
        selection,
        dimensions,
        changedRegion: { start: [0, 0, 0], end: [...dimensions] },
        horizontal,
        values: snapshot && !target ? sampled.values.slice() : sampled.values,
        readiness: snapshot && !target ? sampled.readiness.slice() : sampled.readiness,
        vertical: sampled.vertical,
        verticalSampling: !target ? 'native' : vertical.bounds ? 'interval' : 'linear',
      };
    };

    const spatialChunks = SPATIAL_ROLES.map((role) => array.chunks[axes.indexOf(role)] ?? 1);
    const ranges = spatialChunks.map((chunkSize, axis) => {
      const first = start[axis] ?? 0;
      const stride = step[axis] ?? 1;
      const count = sourceDimensions[axis] ?? 0;
      const result: Array<readonly [number, number]> = [];

      for (let sample = 0; sample < count;) {
        const nextChunk = (Math.floor((first + sample * stride) / chunkSize) + 1) * chunkSize;
        const next = Math.min(count, Math.ceil((nextChunk - first) / stride));
        result.push([sample, next]);
        sample = next;
      }

      return result;
    });
    const jobCount = ranges.reduce((count, axis) => count * axis.length, 1);

    if (!Number.isSafeInteger(jobCount) || jobCount > MAX_CHUNK_JOBS) {
      throw new Error(
        `Source preparation exceeds ${MAX_CHUNK_JOBS} chunk jobs. Select a smaller region or a larger step.`,
      );
    }

    const regionsByChunk = new Map<string, GridReadRegion[]>();
    let regionCount = 0;

    for (const region of request.readRegions ?? []) {
      const matches = ranges.map((axisRanges, axis) =>
        axisRanges.flatMap(([first, last], index) => {
          const sourceStart = (start[axis] ?? 0) + first * (step[axis] ?? 1);
          const sourceEnd = Math.min(end[axis] ?? 0, (start[axis] ?? 0) + last * (step[axis] ?? 1));

          return sourceStart < (region.end[axis] ?? 0) && sourceEnd > (region.start[axis] ?? 0)
            ? [index]
            : [];
        }),
      );

      for (const z of matches[2] ?? []) {
        for (const y of matches[1] ?? []) {
          for (const x of matches[0] ?? []) {
            const key = `${x},${y},${z}`;
            const regions = regionsByChunk.get(key) ?? [];
            regions.push(region);
            regionsByChunk.set(key, regions);
            regionCount++;

            if (regionCount > MAX_CHUNK_JOBS) {
              throw new Error(
                'Too many overlapping read regions. Combine their source bounds before preparation.',
              );
            }
          }
        }
      }
    }

    const jobs: Array<GridReadRegion & { regions?: readonly GridReadRegion[] }> = [];

    for (const [zi, [z0, z1]] of (ranges[2] ?? []).entries()) {
      for (const [yi, [y0, y1]] of (ranges[1] ?? []).entries()) {
        for (const [xi, [x0, x1]] of (ranges[0] ?? []).entries()) {
          const first: readonly [number, number, number] = [x0, y0, z0];
          const last: readonly [number, number, number] = [x1, y1, z1];
          const selected = request.readRegions
            ? (regionsByChunk.get(`${xi},${yi},${zi}`) ?? [])
            : undefined;

          if (selected && selected.length === 0) {
            continue;
          }

          jobs.push({
            start: [...first],
            end: [...last],
            priority: selected
              ? selected.reduce(
                  (priority, region) => Math.min(priority, region.priority ?? 0),
                  Number.POSITIVE_INFINITY,
                )
              : 0,
            ...(selected && { regions: selected }),
          });
        }
      }
    }

    let completed = 0;
    const load = async (
      job: GridReadRegion & { regions?: readonly GridReadRegion[] },
    ): Promise<void> => {
      const localStart: Vector3 = [
        start[0] + job.start[0] * step[0],
        start[1] + job.start[1] * step[1],
        start[2] + job.start[2] * step[2],
      ];
      const localEnd: Vector3 = [
        Math.min(end[0], start[0] + job.end[0] * step[0]),
        Math.min(end[1], start[1] + job.end[1] * step[1]),
        Math.min(end[2], start[2] + job.end[2] * step[2]),
      ];
      const sample = await readGridArray(
        array,
        axes.map((_, index) => index),
        {
          ...context,
          options: {
            ...request,
            region: { start: localStart, end: localEnd, step },
            priority: (request.priority ?? 0) + (job.priority ?? 0),
          },
        },
        field.values,
      );
      signal.throwIfAborted();

      for (let z = job.start[2]; z < job.end[2]; z++) {
        for (let y = job.start[1]; y < job.end[1]; y++) {
          for (let x = job.start[0]; x < job.end[0]; x++) {
            const sourceIndex = [
              start[0] + x * step[0],
              start[1] + y * step[1],
              start[2] + z * step[2],
            ];

            if (
              job.regions &&
              !job.regions.some((region) =>
                sourceIndex.every(
                  (index, axis) =>
                    index >= (region.start[axis] ?? 0) && index < (region.end[axis] ?? 0),
                ),
              )
            ) {
              continue;
            }

            const index = x + y * sourceDimensions[0] + z * planeSize;
            const physicalHeight = vertical.centers[vertical.layout === 'axis' ? z : index];
            const value = Math.fround(sample(x - job.start[0], y - job.start[1], z - job.start[2]));
            const valid = Number.isFinite(value) && Number.isFinite(physicalHeight);

            values[index] = valid ? value : Number.NaN;
            readiness[index] = valid ? GridSampleStatus.Valid : GridSampleStatus.Missing;
          }
        }
      }

      completed++;

      if (
        request.onProgress &&
        (completed === jobs.length || performance.now() - lastPublish >= PROGRESS_INTERVAL_MS)
      ) {
        request.onProgress(result(true));
        lastPublish = performance.now();
      }
    };

    jobs.sort((left, right) => (left.priority ?? 0) - (right.priority ?? 0));
    const pending = jobs.values();
    const run = async (): Promise<void> => {
      for (const job of pending) {
        signal.throwIfAborted();
        await load(job);
      }
    };

    // Bound temporary Zarrita selections as well as native requests in the source cache.
    await Promise.all(Array.from({ length: Math.min(PREPARATION_CONCURRENCY, jobs.length) }, run));

    signal.throwIfAborted();

    return result(false);
  } finally {
    work.abort();
  }
}

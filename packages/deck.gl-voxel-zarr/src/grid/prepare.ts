import type { Vector3 } from 'deck.gl-voxel';
import { DEFAULT_MAX_CELLS } from '../limits.js';
import type { FieldMetadata } from '../zarr/field-metadata.js';
import { type GridReadContext, readGridArray } from './read.js';
import {
  type GridPlacement,
  GridSampleStatus,
  type PreparedGrid,
  type PrepareGridOptions,
} from './types.js';
import {
  createRegularVerticalCoordinates,
  readVerticalCoordinates,
  resampleVerticalSamples,
  validateGridVerticalAxis,
} from './vertical.js';

const DEFAULT_MAX_GRID_BYTES = 128 * 1024 * 1024;
const PROGRESS_INTERVAL_MS = 50;
const SPATIAL_ROLES = ['x', 'y', 'z'] as const;

/**
 * Prepares a bounded field region for either renderer without creating meshes or display coordinates.
 * Values are unpacked into owned float32 arrays. Scientific missing values become NaN.
 * Values outside the finite float32 range are also marked missing.
 * Horizontal coordinates stay in the source CRS and vertical coordinates use positive-up meters.
 * Native irregular heights and intervals are preserved unless regular vertical sampling is requested.
 * Interval bounds currently require a one-dimensional stored coordinate.
 * The supplied source cache remains caller-owned. Preparation never disposes it.
 * Progress snapshots own their values and readiness arrays and share immutable coordinate arrays.
 * @throws If placement or selections or physical coordinates are unsupported or allocation limits are exceeded.
 * @throws If a read fails or is cancelled. Already completed snapshots remain unchanged.
 */
export async function prepareFieldGrid(
  field: FieldMetadata,
  options: PrepareGridOptions,
): Promise<PreparedGrid> {
  options.signal?.throwIfAborted();
  const array = field.array;

  if (!array.is('number')) {
    throw new Error('Grid preparation requires numeric scalar data.');
  }

  const axes = field.dimensions.map((dimension) => dimension.role);
  const sizes = SPATIAL_ROLES.map((role) => field.dimensions[axes.indexOf(role)]?.size);

  if (SPATIAL_ROLES.some((role) => axes.filter((axis) => axis === role).length !== 1)) {
    throw new Error('Grid preparation requires one X and Y and Z dimension.');
  }

  const start: Vector3 = [...options.region.start];
  const end: Vector3 = [...options.region.end];
  const step: Vector3 = [...(options.region.step ?? [1, 1, 1])];

  const maxCells = options.maxCells ?? DEFAULT_MAX_CELLS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_GRID_BYTES;

  if (start.length !== 3 || end.length !== 3 || step.length !== 3) {
    throw new Error('Grid region requires three indices in XYZ order.');
  }

  if (![maxCells, maxBytes].every((limit) => Number.isSafeInteger(limit) && limit > 0)) {
    throw new Error('Grid allocation limits must be positive safe integers.');
  }

  for (let axis = 0; axis < 3; axis++) {
    const first = start[axis],
      last = end[axis],
      stride = step[axis],
      size = sizes[axis];

    if (
      first === undefined ||
      last === undefined ||
      stride === undefined ||
      size === undefined ||
      ![first, last, stride].every(Number.isSafeInteger) ||
      first < 0 ||
      last <= first ||
      last > size ||
      stride < 1
    ) {
      throw new Error(
        'Grid region requires ordered in-bounds XYZ indices and positive integer steps.',
      );
    }
  }

  const sourceDimensions: Vector3 = [
    Math.ceil((end[0] - start[0]) / step[0]),
    Math.ceil((end[1] - start[1]) / step[1]),
    Math.ceil((end[2] - start[2]) / step[2]),
  ];

  const target = options.vertical ? { ...options.vertical } : undefined;

  if (target) {
    validateGridVerticalAxis(target);
  }

  const dimensions: Vector3 = [
    sourceDimensions[0],
    sourceDimensions[1],
    target?.count ?? sourceDimensions[2],
  ];
  const sourceCount = sourceDimensions.reduce((count, size) => count * size, 1);
  const outputCount = dimensions.reduce((count, size) => count * size, 1);

  if (
    ![sourceCount, outputCount].every((count) => Number.isSafeInteger(count) && count <= maxCells)
  ) {
    throw new Error(`Selected source or output grid exceeds maxCells (${maxCells}).`);
  }

  // Reserve for the largest selected coordinate read as well as values and readiness.
  // Native chunks can be larger than this region and have a separate cache budget.
  const sampleBytes = Float32Array.BYTES_PER_ELEMENT + Uint8Array.BYTES_PER_ELEMENT;
  const preparedBytes = sourceCount * sampleBytes;

  const centerBytes = sourceCount * Float64Array.BYTES_PER_ELEMENT;
  const boundBytes = field.coordinates.some(
    (coordinate) => coordinate.role === 'z' && coordinate.boundsPath,
  )
    ? sourceDimensions[2] * 2 * Float64Array.BYTES_PER_ELEMENT
    : 0;
  const coordinateBytes = centerBytes + boundBytes;
  const selectedReadBytes = coordinateBytes;

  const targetCenterBytes = target ? target.count * Float64Array.BYTES_PER_ELEMENT : 0;
  const targetBoundBytes = targetCenterBytes * 2;
  const targetBytes = target ? outputCount * sampleBytes + targetCenterBytes + targetBoundBytes : 0;
  const snapshotBytes = options.onProgress ? outputCount * sampleBytes : 0;

  const requiredBytes =
    preparedBytes + coordinateBytes + selectedReadBytes + targetBytes + snapshotBytes;

  if (!Number.isSafeInteger(requiredBytes) || requiredBytes > maxBytes) {
    throw new Error(
      `Grid preparation requires up to ${requiredBytes} bytes; maxBytes is ${maxBytes}.`,
    );
  }

  const selection = { ...options.selection };

  for (const key of Object.keys(selection)) {
    const index = Number(key);

    if (
      String(index) !== key ||
      !Number.isSafeInteger(index) ||
      index < 0 ||
      index >= axes.length ||
      SPATIAL_ROLES.some((role) => role === axes[index])
    ) {
      throw new Error('Grid selections must name non-spatial stored dimension numbers.');
    }
  }

  for (const [index, dimension] of field.dimensions.entries()) {
    if (SPATIAL_ROLES.some((role) => role === dimension.role)) {
      continue;
    }

    const value = selection[index];

    if (
      value === undefined ||
      !Number.isSafeInteger(value) ||
      value < 0 ||
      value >= dimension.size
    ) {
      throw new Error(`Select a valid index for stored dimension ${index}.`);
    }
  }

  if (!Number.isFinite(options.priority ?? 0)) {
    throw new Error('Grid read priority must be finite.');
  }

  const placement: GridPlacement | undefined = options.placement
    ? {
        ...options.placement,
        origin: [...options.placement.origin],
        spacing: [...options.placement.spacing],
      }
    : undefined;

  if (
    placement &&
    (placement.origin.length !== 3 ||
      placement.spacing.length !== 3 ||
      !placement.origin.every(Number.isFinite) ||
      !placement.spacing.every((value) => Number.isFinite(value) && value !== 0))
  ) {
    throw new Error('Grid placement requires a finite XYZ origin and finite nonzero spacing.');
  }

  const horizontal = getHorizontalPlacement(field, placement, start, step);
  const work = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, work.signal]) : work.signal;
  const request: PrepareGridOptions = {
    ...options,
    region: { start, end, step },
    selection,
    ...(placement && { placement }),
    ...(target && { vertical: target }),
  };

  const context: GridReadContext = { field, options: request, selection, step, signal };

  try {
    const vertical = await readVerticalCoordinates(context, sourceDimensions);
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

    for (let z = 0; z < sourceDimensions[2]; z++) {
      const sample = await readGridArray(
        array,
        axes.map((_, index) => index),
        context,
        field.values,
        z,
      );

      for (let y = 0; y < sourceDimensions[1]; y++) {
        for (let x = 0; x < sourceDimensions[0]; x++) {
          const index = x + y * sourceDimensions[0] + z * planeSize;
          const physicalHeight = vertical.centers[vertical.layout === 'axis' ? z : index];
          const value = Math.fround(sample(x, y, z));
          const valid = Number.isFinite(value) && Number.isFinite(physicalHeight);

          values[index] = valid ? value : Number.NaN;
          readiness[index] = valid ? GridSampleStatus.Valid : GridSampleStatus.Missing;
        }
      }

      signal.throwIfAborted();

      if (
        request.onProgress &&
        (z === sourceDimensions[2] - 1 || performance.now() - lastPublish >= PROGRESS_INTERVAL_MS)
      ) {
        request.onProgress(result(true));
        lastPublish = performance.now();
      }
    }

    signal.throwIfAborted();

    return result(false);
  } finally {
    work.abort();
  }
}

function getHorizontalPlacement(
  field: FieldMetadata,
  placement: PrepareGridOptions['placement'],
  start: Vector3,
  step: Vector3,
): PreparedGrid['horizontal'] {
  let affine: readonly number[];

  if (field.geoZarr) {
    if (placement) {
      throw new Error('GeoZarr supplies placement. Remove the plain Zarr placement.');
    }

    if (!field.level || (field.attributes['spatial:transform_type'] ?? 'affine') !== 'affine') {
      throw new Error('Grid preparation supports affine GeoZarr placement.');
    }

    affine = field.level.affine;
  } else {
    if (!placement) {
      throw new Error('Plain Zarr grid preparation requires explicit placement.');
    }

    affine = [
      placement.spacing[0],
      0,
      placement.origin[0],
      0,
      placement.spacing[1],
      placement.origin[1],
    ];
  }

  const [a, b, c, d, e, f] = affine;
  const determinant =
    a === undefined || b === undefined || d === undefined || e === undefined
      ? Number.NaN
      : a * e - b * d;

  if (
    a === undefined ||
    b === undefined ||
    c === undefined ||
    d === undefined ||
    e === undefined ||
    f === undefined ||
    !affine.every(Number.isFinite) ||
    !Number.isFinite(determinant) ||
    determinant === 0
  ) {
    throw new Error('Grid XY placement must be a finite invertible affine transform.');
  }

  const offset = field.geoZarr?.registration === 'node' ? 0 : 0.5;
  const result: PreparedGrid['horizontal'] = {
    affine: [
      a * step[0],
      b * step[1],
      a * (start[0] + offset) + b * (start[1] + offset) + c,
      d * step[0],
      e * step[1],
      d * (start[0] + offset) + e * (start[1] + offset) + f,
    ],
    crs: field.geoZarr?.crs ?? (placement?.crs ? { code: placement.crs } : undefined),
  };

  if (!result.affine.every(Number.isFinite)) {
    throw new Error('Grid XY placement produces non-finite sample coordinates.');
  }

  return result;
}

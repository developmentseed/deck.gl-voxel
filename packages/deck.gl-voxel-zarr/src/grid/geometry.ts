import type { Vector3 } from 'deck.gl-voxel';
import { DEFAULT_MAX_CELLS } from '../limits.js';
import type { FieldMetadata } from '../zarr/field-metadata.js';
import type { GridReadContext } from './read.js';
import type { GridPlacement, GridReadRegion, PreparedGrid, PrepareGridOptions } from './types.js';
import { readVerticalCoordinates, validateGridVerticalAxis } from './vertical.js';

const DEFAULT_MAX_GRID_BYTES = 128 * 1024 * 1024;
const SPATIAL_ROLES = ['x', 'y', 'z'] as const;

/** Validates preparation limits and placement before reading only the physical coordinates. */
export async function readGridGeometry(field: FieldMetadata, options: PrepareGridOptions) {
  options.signal?.throwIfAborted();
  const array = field.array;

  if (!array.is('number')) {
    throw new Error('Grid preparation requires numeric scalar data.');
  }

  const sizes = getGridDimensions(field);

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

  validateGridSelection(field, selection);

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

  const readRegions = options.readRegions?.map((region): GridReadRegion => {
    if (
      !region.start.every(
        (value, axis) =>
          Number.isSafeInteger(value) &&
          value >= (start[axis] ?? 0) &&
          value < (region.end[axis] ?? 0),
      ) ||
      !region.end.every(
        (value, axis) => Number.isSafeInteger(value) && value <= (end[axis] ?? 0),
      ) ||
      region.start.length !== 3 ||
      region.end.length !== 3 ||
      !Number.isFinite(region.priority ?? 0)
    ) {
      throw new Error('Read regions require in-bounds source indices and finite priority.');
    }

    return {
      start: [region.start[0], region.start[1], region.start[2]],
      end: [region.end[0], region.end[1], region.end[2]],
      ...(region.priority !== undefined && { priority: region.priority }),
    };
  });

  const horizontal = getHorizontalPlacement(field, placement, start, step);
  const request: PrepareGridOptions = {
    ...options,
    region: { start, end, step },
    selection,
    ...(readRegions && { readRegions }),
    ...(placement && { placement }),
    ...(target && { vertical: target }),
  };

  const context: GridReadContext = {
    field,
    options: request,
    selection,
    step,
    signal: options.signal ?? new AbortController().signal,
  };

  const vertical = await readVerticalCoordinates(context, sourceDimensions);

  return { context, dimensions, sourceDimensions, horizontal, vertical };
}

/** Checks stored lengths and spatial roles once for both source opening and bounded reads. */
export function getGridDimensions(field: FieldMetadata): Vector3 {
  const axes = field.dimensions.map((dimension) => dimension.role);
  const x = field.dimensions[axes.indexOf('x')]?.size;
  const y = field.dimensions[axes.indexOf('y')]?.size;
  const z = field.dimensions[axes.indexOf('z')]?.size;

  if (
    x === undefined ||
    y === undefined ||
    z === undefined ||
    SPATIAL_ROLES.some((role) => axes.filter((axis) => axis === role).length !== 1) ||
    !field.dimensions.every(
      (dimension) => Number.isSafeInteger(dimension.size) && dimension.size > 0,
    )
  ) {
    throw new Error(
      'Grid preparation requires one X and Y and Z dimension with positive stored lengths.',
    );
  }

  return [x, y, z];
}

/** Requires an in-range fixed index for every non-spatial dimension before source reads begin. */
export function validateGridSelection(
  field: FieldMetadata,
  selection: Readonly<Record<number, number>>,
): void {
  const axes = field.dimensions.map((dimension) => dimension.role);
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

import {
  type AbsolutePath,
  type Attributes,
  type DataType,
  get,
  root,
  type Array as ZarrArray,
} from 'zarrita';
import { decodeValue, isMissingValue, readValueMetadata } from './value-metadata.js';

/** Application roles assigned to stored dimensions. Null leaves a dimension for explicit selection. */
export type Axis = 'x' | 'y' | 'z' | 'time' | null;

/** Coordinate metadata with the original Zarrita array kept for later bounded reads. */
export interface CoordinateMetadata {
  readonly array: ZarrArray<DataType>;
  readonly role: Axis;
  readonly units: string | undefined;
  readonly positive: 'up' | 'down' | undefined;
  readonly boundsPath: AbsolutePath | undefined;
}

/** A regular physical vertical axis in meters with positive values pointing upward. */
export interface RegularVerticalAxis {
  readonly count: number;
  /** First cell edge rather than the first cell center. */
  readonly origin: number;
  readonly spacing: number;
}

const METERS_PER_UNIT: Readonly<Record<string, number>> = {
  m: 1,
  meter: 1,
  meters: 1,
  metre: 1,
  metres: 1,
  km: 1000,
  kilometer: 1000,
  kilometers: 1000,
  kilometre: 1000,
  kilometres: 1000,
  cm: 0.01,
  centimeter: 0.01,
  centimeters: 0.01,
  centimetre: 0.01,
  centimetres: 0.01,
  mm: 0.001,
  millimeter: 0.001,
  millimeters: 0.001,
  millimetre: 0.001,
  millimetres: 0.001,
};
const LONGITUDE_UNITS = new Set([
  'degrees_east',
  'degree_east',
  'degree_e',
  'degrees_e',
  'degreee',
  'degreese',
]);
const LATITUDE_UNITS = new Set([
  'degrees_north',
  'degree_north',
  'degree_n',
  'degrees_n',
  'degreen',
  'degreesn',
]);
const PRESSURE_UNITS = new Set([
  'pa',
  'hpa',
  'kpa',
  'bar',
  'mbar',
  'pascal',
  'pascals',
  'millibar',
  'millibars',
]);

/** Identifies CF coordinate roles from declared attributes. Dimension names alone do not imply physical axes. */
export function readCoordinateRole(attrs: Attributes): Axis {
  const standardName = attrs.standard_name;
  const units = typeof attrs.units === 'string' ? attrs.units.trim().toLowerCase() : '';
  const declared = typeof attrs.axis === 'string' ? attrs.axis.toUpperCase() : undefined;
  const axisRoles: Readonly<Record<string, Axis>> = { X: 'x', Y: 'y', Z: 'z', T: 'time' };
  if (attrs.axis !== undefined && (!declared || axisRoles[declared] === undefined)) {
    throw new Error('CF coordinate axis must be X or Y or Z or T.');
  }
  const byAxis = declared ? (axisRoles[declared] ?? null) : null;
  let byMeaning: Axis = null;
  if (
    standardName === 'longitude' ||
    standardName === 'projection_x_coordinate' ||
    LONGITUDE_UNITS.has(units)
  ) {
    byMeaning = 'x';
  } else if (
    standardName === 'latitude' ||
    standardName === 'projection_y_coordinate' ||
    LATITUDE_UNITS.has(units)
  ) {
    byMeaning = 'y';
  } else if (
    standardName === 'height' ||
    standardName === 'altitude' ||
    standardName === 'depth' ||
    standardName === 'air_pressure' ||
    PRESSURE_UNITS.has(units) ||
    attrs.positive !== undefined ||
    attrs.formula_terms !== undefined
  ) {
    byMeaning = 'z';
  } else if (standardName === 'time' || /\s+since\s+/i.test(units)) {
    byMeaning = 'time';
  }
  if (byAxis && byMeaning && byAxis !== byMeaning) {
    throw new Error(
      'Coordinate axis disagrees with its standard_name or units. Supply an explicit axis mapping.',
    );
  }
  return byAxis ?? byMeaning;
}

/**
 * Describes a coordinate array without reading its values or bounds.
 * Explicit role and direction settings take precedence over metadata.
 * Vertical units support meters and kilometers and centimeters and millimeters.
 * Unit symbols retain their case. Missing direction defaults to down for depth and up otherwise.
 * Height and depth arrays may depend on several dimensions and remain lazy here.
 */
export function readCoordinateMetadata(
  array: ZarrArray<DataType>,
  options: { readonly role?: Axis; readonly positive?: 'up' | 'down' } = {},
): CoordinateMetadata {
  const attrs = array.attrs ?? {};
  const role = options.role === undefined ? readCoordinateRole(attrs) : options.role;
  const units = attrs.units;
  if (units !== undefined && typeof units !== 'string') {
    throw new Error(`Coordinate units at ${array.path} must be a string.`);
  }
  let positive: 'up' | 'down' | undefined;
  if (role === 'z') {
    const direction =
      options.positive ?? attrs.positive ?? (attrs.standard_name === 'depth' ? 'down' : 'up');
    if (typeof direction !== 'string' || !['up', 'down'].includes(direction.toLowerCase())) {
      throw new Error(`Vertical positive at ${array.path} must be up or down.`);
    }
    positive = direction.toLowerCase() === 'up' ? 'up' : 'down';
    if (
      attrs.formula_terms !== undefined ||
      typeof units !== 'string' ||
      !Object.hasOwn(METERS_PER_UNIT, units.trim())
    ) {
      throw new Error(
        `Vertical coordinate ${array.path} needs physical height or depth in supported length units. Pressure and model levels require a supplied physical-height array.`,
      );
    }
  }
  if (attrs.bounds !== undefined && typeof attrs.bounds !== 'string') {
    throw new Error(`Coordinate bounds at ${array.path} must name an array.`);
  }
  const parentPath = array.path.slice(0, array.path.lastIndexOf('/')) || '/';
  return {
    array,
    role,
    units,
    positive,
    boundsPath:
      typeof attrs.bounds === 'string'
        ? root(array.store).resolve(parentPath).resolve(attrs.bounds).path
        : undefined,
  };
}

/**
 * Reads one physical vertical axis and converts its cell centers to positive-up meters.
 * Packed values are checked for missing data before scale and offset are applied.
 * Multidimensional height fields must be read in bounded regions by data preparation.
 * The returned values own their buffer and do not change the source chunks.
 * @throws If values are missing or non-finite or do not run strictly in one direction.
 */
export async function readVerticalValues(
  coordinate: CoordinateMetadata,
  signal?: AbortSignal,
): Promise<Float64Array> {
  signal?.throwIfAborted();
  const { array, units } = coordinate;

  if (coordinate.role !== 'z' || array.shape.length !== 1 || !array.is('number') || !units) {
    throw new Error(
      'Expected a one-dimensional numeric vertical coordinate. Read per-column heights through bounded data preparation.',
    );
  }

  const scale = getVerticalScale(coordinate);
  const metadata = readValueMetadata(array);

  const { data } = await get(array, null, signal ? { signal } : {});
  signal?.throwIfAborted();

  const values = Float64Array.from(data, (value) => {
    if (isMissingValue(value, metadata)) {
      throw new Error(`Vertical coordinate ${array.path} contains missing values.`);
    }

    return decodeValue(value, metadata) * scale;
  });

  if (!values.length) {
    throw new Error(`Vertical coordinate ${array.path} has no values.`);
  }

  if (!areVerticalCentersMonotonic(values)) {
    throw new Error(`Vertical coordinates at ${array.path} must be finite and strictly monotonic.`);
  }

  return values;
}

/**
 * Checks that each column runs strictly in one physical direction.
 * Values contain Z planes with columns changing fastest. Use one column for a shared axis.
 * Per-column coordinates may skip missing positions without changing the order of finite centers.
 */
export function areVerticalCentersMonotonic(
  values: Float64Array,
  columns = 1,
  allowMissing = false,
): boolean {
  if (columns < 1 || values.length % columns !== 0 || values.length === 0) {
    return false;
  }

  for (let column = 0; column < columns; column++) {
    let previous: number | undefined;
    let direction = 0;

    for (let index = column; index < values.length; index += columns) {
      const value = values[index];

      if (value === undefined || !Number.isFinite(value)) {
        if (allowMissing) {
          continue;
        }

        return false;
      }

      if (previous !== undefined) {
        const change = Math.sign(value - previous);

        if (change === 0 || (direction !== 0 && change !== direction)) {
          return false;
        }

        direction = change;
      }

      previous = value;
    }
  }

  return true;
}

/** Multiplier from decoded coordinate units to physical meters with positive values pointing up. */
export function getVerticalScale(coordinate: CoordinateMetadata): number {
  const units = coordinate.units?.trim();
  const scale = units && Object.hasOwn(METERS_PER_UNIT, units) ? METERS_PER_UNIT[units] : undefined;

  if (coordinate.role !== 'z' || scale === undefined) {
    throw new Error(`Unsupported vertical units at ${coordinate.array.path}.`);
  }

  return scale * (coordinate.positive === 'down' ? -1 : 1);
}

/**
 * Reads the regular physical axis required by the current renderers.
 * The first edge lies half a cell before the first center.
 * A relative tolerance of 1e-5 of the cell spacing allows stored floating-point rounding.
 * @throws If the coordinate count differs or its spacing is irregular.
 */
export async function readRegularVerticalAxis(
  coordinate: CoordinateMetadata,
  count: number,
  signal?: AbortSignal,
): Promise<RegularVerticalAxis> {
  if (coordinate.array.shape.length !== 1 || coordinate.array.shape[0] !== count || count < 2) {
    throw new Error('Expected at least two vertical cell centers matching the field depth.');
  }
  const values = await readVerticalValues(coordinate, signal);
  const first = values[0];
  const second = values[1];
  if (first === undefined || second === undefined) {
    throw new Error('Expected at least two vertical cell centers.');
  }
  const spacing = second - first;
  if (
    !values.every(
      (value, index) => Math.abs(value - first - index * spacing) <= Math.abs(spacing) * 1e-5,
    )
  ) {
    throw new Error('Vertical cell centers must be uniformly spaced for this renderer.');
  }
  const origin = first - spacing / 2;
  if (!Number.isFinite(origin)) {
    throw new Error('The vertical cell edge must be finite in meters.');
  }
  return { count, origin: origin === 0 && coordinate.positive === 'down' ? -0 : origin, spacing };
}

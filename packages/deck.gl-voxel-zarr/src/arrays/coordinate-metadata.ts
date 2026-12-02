import {
  type AbsolutePath,
  type Attributes,
  type DataType,
  root,
  type Array as ZarrArray,
} from 'zarrita';

/** Axis roles assigned to stored dimensions. Null means the caller must select an index. */
export type Axis = 'x' | 'y' | 'z' | 'time' | null;

/** Coordinate attributes and the Zarrita array used to read values later. */
export interface CoordinateMetadata {
  readonly array: ZarrArray<DataType>;
  readonly role: Axis;
  readonly units: string | undefined;
  readonly positive: 'up' | 'down' | undefined;
  readonly boundsPath: AbsolutePath | undefined;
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

/** Identifies axes from CF attributes. A dimension name alone does not identify a physical axis. */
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
 * Reads coordinate attributes without fetching values or bounds.
 * Explicit role and direction settings override the stored attributes.
 * Vertical units can be meters or kilometers or centimeters or
 * millimeters. Unit symbols are case-sensitive.
 * Depth defaults to positive down. Other length coordinates default to positive up.
 * Height and depth arrays can depend on several dimensions. Their values are read later.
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

/** Scale factor that converts decoded coordinates to meters with positive values pointing up. */
export function getVerticalScale(coordinate: CoordinateMetadata): number {
  const units = coordinate.units?.trim();
  const scale = units && Object.hasOwn(METERS_PER_UNIT, units) ? METERS_PER_UNIT[units] : undefined;

  if (coordinate.role !== 'z' || scale === undefined) {
    throw new Error(`Unsupported vertical units at ${coordinate.array.path}.`);
  }

  return scale * (coordinate.positive === 'down' ? -1 : 1);
}

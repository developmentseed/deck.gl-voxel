import type { GeoZarrMetadata, MultiscaleLevel } from '@developmentseed/geozarr';
import {
  type Attributes,
  type DataType,
  NotFoundError,
  open,
  root,
  type Array as ZarrArray,
} from 'zarrita';
import type { ZarrStore } from '../storage/store-types.js';
import type { ZarrNode } from './array-selection.js';
import {
  type Axis,
  type CoordinateMetadata,
  readCoordinateMetadata,
} from './coordinate-metadata.js';
import {
  hasGeoZarrMetadata,
  parseGeoZarrMetadata,
  readGeoZarrAttributes,
} from './geozarr-attributes.js';
import { readValueMetadata, type ValueMetadata } from './value-decoding.js';

/** A stored dimension and its axis role. Dimensions without a role need a fixed index. */
export interface DimensionMetadata {
  readonly name: string | null;
  readonly size: number;
  readonly role: Axis;
}

/** Array metadata used by both render modes before reading values. */
export interface FieldMetadata {
  readonly array: ZarrArray<DataType, ZarrStore>;
  readonly attributes: Attributes;
  readonly dimensions: readonly DimensionMetadata[];
  readonly coordinates: readonly CoordinateMetadata[];
  readonly values: ValueMetadata;
  readonly geoZarr: GeoZarrMetadata | undefined;
  readonly level: MultiscaleLevel | undefined;
}

/** Resolution selection and coordinate overrides used while reading array metadata. */
export interface FieldMetadataOptions {
  /** Roles for plain Zarr in stored dimension order. GeoZarr supplies its own spatial roles. */
  readonly axes?: readonly Axis[];

  /** Relative path of a declared GeoZarr resolution level. */
  readonly levelPath?: string;

  /**
   * Resolution used when levelPath is absent.
   * @default 'coarsest'
   */
  readonly defaultLevel?: 'finest' | 'coarsest';

  /**
   * Stored dimension assigned to Z. Use this when a
   * physical-height array spans several dimensions.
   */
  readonly verticalDimension?: string;

  /**
   * Coordinate path relative to the selected array's parent.
   * An absolute path starts at the store root.
   */
  readonly verticalCoordinates?: string;

  /** Physical bounds supplied by the caller replace labels on verticalDimension. */
  readonly verticalBounds?: readonly (readonly [number, number])[];

  /** Overrides the coordinate's positive attribute. Omit to follow the stored direction. */
  readonly verticalPositive?: 'up' | 'down';
  readonly signal?: AbortSignal;
}

/**
 * Reads metadata for the selected array or multiscale group without fetching data chunks.
 * GeoZarr utilities read map placement. CF coordinate attributes identify the other axes.
 * A GeoZarr dimension named time is treated as time even without a coordinate array.
 * Coordinate arrays are opened here and their values are read later.
 * Dimensions without a known role need a fixed index.
 * Pressure and model levels need physical heights.
 * The returned Zarrita arrays keep their store and accept a separate signal for each later read.
 * @throws If metadata conflicts or an explicitly selected coordinate cannot be opened.
 */
export async function readFieldMetadata(
  node: ZarrNode,
  options: FieldMetadataOptions = {},
): Promise<FieldMetadata> {
  const { signal } = options;

  signal?.throwIfAborted();

  if (options.verticalBounds && options.verticalCoordinates) {
    throw new Error('Use either physical coordinate arrays or explicit vertical bounds.');
  }

  const openOptions = signal ? { signal } : {};
  const attributes = await readGeoZarrAttributes(root(node.store), node, openOptions);
  const geoZarr = hasGeoZarrMetadata(attributes) ? parseGeoZarrMetadata(attributes) : undefined;

  if (geoZarr && options.axes) {
    throw new Error(
      'GeoZarr supplies the grid layout. Remove the plain Zarr layout or axes override.',
    );
  }

  const level =
    geoZarr &&
    (options.levelPath === undefined
      ? options.defaultLevel === 'finest'
        ? geoZarr.levels[0]
        : geoZarr.levels.at(-1)
      : geoZarr.levels.find((entry) => entry.path === options.levelPath));

  if (geoZarr && !level) {
    throw new Error('The selected GeoZarr resolution level does not exist.');
  }

  if (node.kind === 'array' && level && level.path !== '.') {
    throw new Error('Select the multiscale group to choose a resolution level.');
  }

  if (node.kind === 'group' && !level) {
    throw new Error(
      'A field group requires supported GeoZarr metadata. Select an array otherwise.',
    );
  }

  const array =
    node.kind === 'array'
      ? node
      : await open(node.resolve(level?.path ?? '.'), { kind: 'array', ...openOptions });
  const names = readDimensionNames(array);

  if (
    options.axes &&
    (options.axes.length !== array.shape.length ||
      !options.axes.every((axis) => axis === null || ['x', 'y', 'z', 'time'].includes(axis)))
  ) {
    throw new Error('Explicit axes must provide one supported role per stored dimension.');
  }

  if (options.verticalDimension && !names.includes(options.verticalDimension)) {
    throw new Error(
      `Vertical dimension ${options.verticalDimension} does not exist in ${array.path}.`,
    );
  }

  const roles: Axis[] = names.map((name, index) => {
    if (options.axes) {
      return options.axes[index] ?? null;
    }

    if (name !== null && name === geoZarr?.axes[geoZarr.xAxisIndex]) {
      return 'x';
    }

    if (name !== null && name === geoZarr?.axes[geoZarr.yAxisIndex]) {
      return 'y';
    }

    if (name !== null && name === options.verticalDimension) {
      return 'z';
    }

    if (geoZarr && name === 'time') {
      return 'time';
    }

    return null;
  });
  const parentPath = array.path.slice(0, array.path.lastIndexOf('/')) || '/';
  const parent = root(array.store).resolve(parentPath);
  const coordinates: CoordinateMetadata[] = [];
  const openCoordinate = async (
    path: string,
    required: boolean,
    vertical = false,
  ): Promise<void> => {
    const location = parent.resolve(path);

    if (
      options.verticalBounds &&
      options.verticalDimension &&
      location.path === parent.resolve(options.verticalDimension).path
    ) {
      return;
    }

    if (coordinates.some((coordinate) => coordinate.array.path === location.path)) {
      return;
    }

    const coordinate = await open(location, { kind: 'array', ...openOptions }).catch(
      (error: unknown) => {
        if (!required && error instanceof NotFoundError) {
          return undefined;
        }

        throw error;
      },
    );

    if (!coordinate) {
      return;
    }

    const coordinateNames = readDimensionNames(coordinate);
    const coordinateName =
      coordinateNames[0] ?? location.path.slice(location.path.lastIndexOf('/') + 1);

    // A supplied physical-height array replaces the model coordinate for this dimension.
    if (
      !vertical &&
      options.verticalCoordinates &&
      options.verticalDimension === coordinateName &&
      coordinate.shape.length === 1
    ) {
      return;
    }

    const description = readCoordinateMetadata(coordinate, {
      ...(vertical && { role: 'z' }),
      ...(vertical && options.verticalPositive && { positive: options.verticalPositive }),
    });

    coordinates.push(description);

    if (coordinate.shape.length === 1) {
      const configuredName = vertical ? options.verticalDimension : undefined;
      const storedName = coordinateNames[0];

      if (configuredName && storedName && configuredName !== storedName) {
        throw new Error(`Coordinate ${coordinate.path} must use matching named field dimensions.`);
      }

      let dimension = names.indexOf(coordinateName);

      if (vertical && !storedName) {
        if (configuredName) {
          dimension = names.indexOf(configuredName);
        } else if (dimension === -1) {
          dimension = roles.indexOf('z');
        }
      }

      if (dimension === -1) {
        throw new Error(`Coordinate ${coordinate.path} must use matching named field dimensions.`);
      }

      if (coordinate.shape[0] !== array.shape[dimension]) {
        throw new Error(`Coordinate ${coordinate.path} does not match its field dimension.`);
      }

      if (!options.axes && description.role) {
        const previous = roles[dimension];

        if (previous && previous !== description.role) {
          throw new Error(`Coordinate ${coordinate.path} conflicts with its dimension role.`);
        }

        roles[dimension] = description.role;
      }
    } else if (coordinate.shape.length > 1) {
      for (const [index, name] of coordinateNames.entries()) {
        const dimension = name === null ? -1 : names.indexOf(name);

        if (dimension === -1 || coordinate.shape[index] !== array.shape[dimension]) {
          throw new Error(
            `Coordinate ${coordinate.path} must use matching named field dimensions.`,
          );
        }
      }
    }
  };

  if (options.verticalCoordinates) {
    await openCoordinate(options.verticalCoordinates, true, true);
  }

  if (!options.axes) {
    for (const [index, name] of names.entries()) {
      if (name === null) {
        continue;
      }

      // GeoZarr already describes XY through its spatial transform.
      if (geoZarr && (roles[index] === 'x' || roles[index] === 'y')) {
        continue;
      }

      await openCoordinate(name, false);
    }
  }

  const auxiliary = array.attrs?.coordinates;

  if (auxiliary !== undefined && typeof auxiliary !== 'string') {
    throw new Error('CF coordinates must be a space-separated list of coordinate names.');
  }

  if (typeof auxiliary === 'string') {
    for (const path of auxiliary.trim().split(/\s+/).filter(Boolean)) {
      await openCoordinate(path, true);
    }
  }

  for (const role of ['x', 'y', 'z', 'time']) {
    if (roles.filter((value) => value === role).length > 1) {
      throw new Error(
        `Several dimensions claim the ${role} role. Supply an explicit axis mapping.`,
      );
    }
  }

  if (geoZarr && level) {
    const x = roles.indexOf('x');
    const y = roles.indexOf('y');

    if (
      x === -1 ||
      y === -1 ||
      array.shape[x] !== level.arrayWidth ||
      array.shape[y] !== level.arrayHeight
    ) {
      throw new Error('GeoZarr spatial shape or dimension names do not match the selected array.');
    }
  }

  signal?.throwIfAborted();

  return {
    array,
    attributes,
    geoZarr,
    level,
    coordinates,
    dimensions: array.shape.map((size, index) => ({
      name: names[index] ?? null,
      size,
      role: roles[index] ?? null,
    })),
    values: readValueMetadata(array),
  };
}

/** Reads Zarrita dimension names or legacy attributes and checks rank and uniqueness. */
export function readDimensionNames(array: ZarrArray<DataType>): readonly (string | null)[] {
  // Zarrita handles v2 attributes. Some v3 arrays also use this older attribute without dimension_names.
  const names: unknown = array.dimensionNames ?? array.attrs?._ARRAY_DIMENSIONS;

  if (names === undefined) {
    return array.shape.map(() => null);
  }

  if (
    !Array.isArray(names) ||
    names.length !== array.shape.length ||
    !names.every((name) => name === null || (typeof name === 'string' && name.length > 0))
  ) {
    throw new Error(`Dimension names at ${array.path} must match the array rank.`);
  }

  const seen = new Set<string>();

  return names.map((name: unknown) => {
    if (name === null) {
      return null;
    }

    if (typeof name !== 'string' || seen.has(name)) {
      throw new Error(`Dimension names at ${array.path} must be unique.`);
    }

    seen.add(name);

    return name;
  });
}

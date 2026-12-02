import { get, type NumberDataType, slice, type Array as ZarrArray } from 'zarrita';
import { type FieldMetadata, readDimensionNames } from '../arrays/array-interpretation.js';
import { decodeValue, readValueMetadata, type ValueMetadata } from '../arrays/value-decoding.js';
import type { PrepareGridOptions } from './grid-types.js';

/** One validated request shared by scalar and coordinate reads. */
export interface GridReadContext {
  readonly field: FieldMetadata;
  readonly options: PrepareGridOptions;
  readonly selection: Readonly<Record<number, number>>;
  readonly step: readonly [number, number, number];
  readonly signal: AbortSignal;
}

/** Matches coordinate dimensions to the selected array by name rather than by length. */
export function getCoordinateDimensionIndices(
  field: FieldMetadata,
  array: ZarrArray<NumberDataType>,
): number[] {
  return readDimensionNames(array).map((name) => {
    let index = field.dimensions.findIndex((dimension) => name !== null && dimension.name === name);

    if (name === null && array.shape.length === 1) {
      index = field.dimensions.findIndex((dimension) => dimension.role === 'z');
    }

    if (index === -1) {
      throw new Error(`Coordinate dimensions at ${array.path} do not match the field.`);
    }

    return index;
  });
}

/**
 * Reads a bounded selection with Zarrita. The returned function
 * applies value decoding without copying the data.
 */
export async function readGridArray(
  array: ZarrArray<NumberDataType>,
  fieldDimensionIndices: readonly number[],
  context: GridReadContext,
  values: ValueMetadata = readValueMetadata(array),
  plane?: number,
): Promise<(x: number, y: number, z: number) => number> {
  const { options, field, step, signal, selection } = context;
  const retained: Array<'x' | 'y' | 'z'> = [];
  const selectors = fieldDimensionIndices.map((dimension) => {
    const role = field.dimensions[dimension]?.role;

    if (role !== 'x' && role !== 'y' && role !== 'z') {
      const index = selection[dimension];

      if (index === undefined) {
        throw new Error('Every non-spatial dimension requires a selection.');
      }

      return index;
    }

    const axis = role === 'x' ? 0 : role === 'y' ? 1 : 2;
    const start = options.region.start[axis];

    if (role === 'z' && plane !== undefined) {
      return start + plane * step[2];
    }

    retained.push(role);

    return slice(start, options.region.end[axis], step[axis]);
  });

  signal.throwIfAborted();

  const chunk = await get(
    context.options.cache.wrapArray(array, { priority: options.priority ?? 0 }),
    selectors,
    { signal },
  );

  signal.throwIfAborted();

  const strides = retained.map((role, index) => {
    const stride = chunk.stride[index];

    if (stride === undefined) {
      throw new Error(`Decoded ${role} stride is missing at ${array.path}.`);
    }

    return { role, stride };
  });

  return (x, y, z) => {
    let offset = 0;

    for (const { role, stride } of strides) {
      offset += (role === 'x' ? x : role === 'y' ? y : z) * stride;
    }

    return decodeValue(chunk.data[offset] ?? Number.NaN, values);
  };
}

import type { DataType, Array as ZarrArray } from 'zarrita';

/** Rules for decoding stored values. Preparation applies these rules when reading data. */
export interface ValueMetadata {
  readonly units: string | undefined;
  /**
   * Multiplier applied to valid stored values.
   * @default 1
   */
  readonly scaleFactor: number;
  /**
   * Offset applied after the multiplier.
   * @default 0
   */
  readonly addOffset: number;
  /** Zarr's value for unstored cells. It is separate from CF missing-value markers. */
  readonly fillValue: number | null;
  /** Missing markers use the stored precision and are checked before scale and offset. */
  readonly missingValues: readonly number[];
  /** Valid limits apply before scale and offset. */
  readonly validMin: number | undefined;
  readonly validMax: number | undefined;
}

/** Checks stored values against missing markers and valid limits. */
export function isMissingValue(value: number, metadata: ValueMetadata): boolean {
  return (
    metadata.missingValues.includes(value) ||
    (metadata.validMin !== undefined && value < metadata.validMin) ||
    (metadata.validMax !== undefined && value > metadata.validMax)
  );
}

/** Applies scale and offset to a stored value. Missing or non-finite results become NaN. */
export function decodeValue(value: number, metadata: ValueMetadata): number {
  if (!Number.isFinite(value) || isMissingValue(value, metadata)) {
    return Number.NaN;
  }

  const decoded = value * metadata.scaleFactor + metadata.addOffset;

  return Number.isFinite(decoded) ? decoded : Number.NaN;
}

/**
 * Reads CF packing and missing-value rules without reading chunks.
 * Floating-point _FillValue markers also support Xarray's Base64 encoding.
 * Zarr fill_value alone does not declare a scientific missing value.
 * @throws If the array is not numeric or its value attributes are invalid.
 */
export function readValueMetadata(array: ZarrArray<DataType>): ValueMetadata {
  if (!array.is('number')) {
    throw new Error(`Expected numeric scalar data at ${array.path}.`);
  }

  const attrs = array.attrs ?? {};
  const numberAttribute = (name: string): number | undefined => {
    const value = attrs[name];

    if (value === undefined) {
      return undefined;
    }

    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(`${name} at ${array.path} must be a finite number.`);
    }

    return value;
  };
  const missingValues: number[] = [];

  for (const name of ['_FillValue', 'missing_value']) {
    let value = attrs[name];

    if (value === undefined || value === null) {
      continue;
    }

    if (name === '_FillValue' && typeof value === 'string' && array.dtype.startsWith('float')) {
      value = decodeXarrayFillValue(value);
    }

    if (name === '_FillValue' && Array.isArray(value)) {
      throw new Error(`_FillValue at ${array.path} must be a single numeric marker.`);
    }

    const markers: unknown[] = Array.isArray(value) ? value : [value];

    for (const marker of markers) {
      if (typeof marker !== 'number') {
        throw new Error(`${name} at ${array.path} must contain numeric missing-value markers.`);
      }

      const storedMarker = array.is('float32') ? Math.fround(marker) : marker;

      if (!missingValues.includes(storedMarker)) {
        missingValues.push(storedMarker);
      }
    }
  }

  let validMin = numberAttribute('valid_min');
  let validMax = numberAttribute('valid_max');

  if (attrs.valid_range !== undefined) {
    const range = attrs.valid_range;

    if (
      validMin !== undefined ||
      validMax !== undefined ||
      !Array.isArray(range) ||
      range.length !== 2 ||
      !range.every((value) => typeof value === 'number' && Number.isFinite(value))
    ) {
      throw new Error(
        `valid_range at ${array.path} must contain two numbers without valid_min or valid_max.`,
      );
    }

    const [minimum, maximum]: unknown[] = range;

    if (typeof minimum !== 'number' || typeof maximum !== 'number') {
      throw new Error(`Invalid valid_range at ${array.path}.`);
    }

    validMin = minimum;
    validMax = maximum;
  }

  if (validMin !== undefined && validMax !== undefined && validMin > validMax) {
    throw new Error(`The valid range at ${array.path} must be increasing.`);
  }

  if (attrs.units !== undefined && typeof attrs.units !== 'string') {
    throw new Error(`units at ${array.path} must be a string.`);
  }

  return {
    units: attrs.units,
    scaleFactor: numberAttribute('scale_factor') ?? 1,
    addOffset: numberAttribute('add_offset') ?? 0,
    fillValue: array.fillValue,
    missingValues,
    validMin,
    validMax,
  };
}

/** Xarray stores floating-point _FillValue attributes as Base64 little-endian float64 values. */
function decodeXarrayFillValue(value: string): number | undefined {
  let binary: string;

  try {
    binary = atob(value);
  } catch {
    return undefined;
  }

  if (binary.length !== Float64Array.BYTES_PER_ELEMENT) {
    return undefined;
  }

  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));

  return new DataView(bytes.buffer).getFloat64(0, true);
}

import type { GribberishCodecConfiguration } from '@mattnucc/gribberish/zarr';
import {
  ChunkCache,
  createChunkedVolumeReader,
  type VolumeReader,
  type VolumeReaderLimits,
} from 'deck.gl-voxel-zarr';
import {
  type Chunk,
  get,
  type Location,
  open,
  type Readable,
  registry,
  root,
  slice,
  type Array as ZarrArray,
} from 'zarrita';
import { openGfsStore } from './gfs-store.js';

const GROUP = 'height_above_mean_sea_level';
const WEST = -125;
const EAST = -66;
const SOUTH = 24;
const NORTH = 50;
const HEIGHT_STEP_METERS = 500;
const HEIGHT_COUNT = 9;
const FRAME_COUNT = 15;

registry.set('gribberish', async () => {
  const { GribberishCodec } = await import('@mattnucc/gribberish/zarr');

  return {
    fromConfig(configuration, { dataType, shape }) {
      return GribberishCodec.fromConfig(configuration as GribberishCodecConfiguration | undefined, {
        data_type: dataType,
        shape,
      });
    },
  };
});

/**
 * Opens a GFS wind reader for the configured geographic window.
 * The registered GRIB codec decodes the components before they are interpolated and combined.
 * @param initializationTimeMs - Forecast initialization time in milliseconds since the Unix epoch.
 * @param stepHours - Hours between displayed frames.
 * @param signal - Cancels catalog, store and coordinate reads.
 * @param limits - Cache byte limit and read concurrency supplied by the layer.
 * @returns A reader that computes wind speed from the two wind components.
 * @throws {Error} If the store cannot be opened or a requested coordinate is missing.
 * @see {@link https://dynamical.org/catalog/noaa-gfs-forecast-virtual/}
 */
export async function openGfsWind(
  initializationTimeMs: number,
  stepHours: number,
  signal: AbortSignal,
  limits: VolumeReaderLimits,
): Promise<VolumeReader> {
  const group = root(await openGfsStore(signal)).resolve(GROUP);
  const [
    initializationTimes,
    leadTimes,
    latitudes,
    longitudes,
    heights,
    eastwardWind,
    northwardWind,
  ] = await Promise.all([
    readCoordinate(group, 'init_time', signal),
    readCoordinate(group, 'lead_time', signal),
    readCoordinate(group, 'latitude', signal),
    readCoordinate(group, 'longitude', signal),
    readCoordinate(group, GROUP, signal),
    open(group.resolve('wind_u'), { kind: 'array', signal }),
    open(group.resolve('wind_v'), { kind: 'array', signal }),
  ]);

  const shape = [
    initializationTimes.length,
    leadTimes.length,
    latitudes.length,
    longitudes.length,
    heights.length,
  ];

  if (
    !eastwardWind.is('float64') ||
    !northwardWind.is('float64') ||
    [eastwardWind, northwardWind].some(
      (array) => array.shape.length !== 5 || array.shape.some((size, i) => size !== shape[i]),
    )
  ) {
    throw new Error('Dynamical GFS wind arrays do not match the expected coordinate axes.');
  }

  const runIndex = coordinateIndex(initializationTimes, initializationTimeMs / 1000);
  const latStart = coordinateIndex(latitudes, NORTH);
  const latEnd = coordinateIndex(latitudes, SOUTH) + 1;
  const lonStart = coordinateIndex(longitudes, WEST);
  const lonEnd = coordinateIndex(longitudes, EAST) + 1;
  const width = lonEnd - lonStart;
  const rows = latEnd - latStart;

  if (width < 2 || rows < 2) {
    throw new Error(
      'Dynamical GFS coordinates do not cover the forecast window in north-up order.',
    );
  }

  const dx = (EAST - WEST) / (width - 1);
  const dy = (SOUTH - NORTH) / (rows - 1);
  const frameLeadIndices = Array.from({ length: FRAME_COUNT }, (_, frameIndex) =>
    coordinateIndex(leadTimes, frameIndex * stepHours * 3600),
  );
  const heightBrackets = Array.from({ length: HEIGHT_COUNT }, (_, index) => {
    const targetHeightMeters = (index + 1) * HEIGHT_STEP_METERS;
    const upperIndex = heights.findIndex((value) => value >= targetHeightMeters);
    const lowerHeightMeters = heights[upperIndex - 1];
    const upperHeightMeters = heights[upperIndex];

    if (
      lowerHeightMeters === undefined ||
      upperHeightMeters === undefined ||
      upperHeightMeters <= lowerHeightMeters
    ) {
      throw new Error(`Dynamical GFS heights do not bracket ${targetHeightMeters} m.`);
    }

    return {
      lowerIndex: upperIndex - 1,
      upperIndex,
      weight: (targetHeightMeters - lowerHeightMeters) / (upperHeightMeters - lowerHeightMeters),
    };
  });
  const componentCacheBytes = Math.floor(limits.maxCacheBytes / 2);
  const componentCache = new ChunkCache<string, Chunk<'float64'>>({
    maxBytes: componentCacheBytes,
    maxRequests: limits.maxRequests,
    load: (key, signal) => {
      const [component, leadIndexText, heightIndexText] = key.split(':');
      const leadIndex = Number(leadIndexText);
      const heightIndex = Number(heightIndexText);
      if (
        !Number.isSafeInteger(leadIndex) ||
        !Number.isSafeInteger(heightIndex) ||
        (component !== 'u' && component !== 'v')
      ) {
        throw new Error('GFS component key is missing its forecast or height.');
      }
      return readComponent(
        component === 'u' ? eastwardWind : northwardWind,
        leadIndex,
        heightIndex,
        signal,
      );
    },
    byteLength: (chunk) => chunk.data.buffer.byteLength,
  });

  function readComponent(
    array: ZarrArray<'float64'>,
    leadIndex: number,
    heightIndex: number,
    signal: AbortSignal,
  ) {
    return get(
      array,
      [runIndex, leadIndex, slice(latStart, latEnd), slice(lonStart, lonEnd), heightIndex],
      { signal },
    );
  }

  return createChunkedVolumeReader({
    geometry: {
      dimensions: [width, rows, HEIGHT_COUNT],
      origin: [WEST - dx / 2, NORTH - dy / 2, HEIGHT_STEP_METERS / 2],
      spacing: [dx, dy, HEIGHT_STEP_METERS],
    },
    geographic: true,
    maxCacheBytes: limits.maxCacheBytes - componentCacheBytes,
    maxRequests: limits.maxRequests,
    frameCount: FRAME_COUNT,
    // Each GRIB chunk covers the whole horizontal grid at one height
    chunkDimensions: [width, rows, 1],
    dispose: () => componentCache.clear(),
    async readChunk(frameIndex, [, , outputHeightIndex], signal) {
      const leadIndex = frameLeadIndices[frameIndex];
      const heightBracket = heightBrackets[outputHeightIndex];
      if (leadIndex === undefined || !heightBracket) {
        throw new Error('GFS forecast frame or height is outside the available range.');
      }
      const { lowerIndex, upperIndex, weight } = heightBracket;
      const [eastLower, eastUpper, northLower, northUpper] = await Promise.all([
        componentCache.read(`u:${leadIndex}:${lowerIndex}`, signal),
        componentCache.read(`u:${leadIndex}:${upperIndex}`, signal),
        componentCache.read(`v:${leadIndex}:${lowerIndex}`, signal),
        componentCache.read(`v:${leadIndex}:${upperIndex}`, signal),
      ]);
      signal.throwIfAborted();
      const values = new Float32Array(width * rows);
      for (let y = 0; y < rows; y++) {
        for (let x = 0; x < width; x++) {
          const eastward = interpolateWind(eastLower, eastUpper, x, y, weight);
          const northward = interpolateWind(northLower, northUpper, x, y, weight);
          values[x + width * y] = Math.hypot(eastward, northward);
        }
      }
      return values;
    },
  });
}

/**
 * Reads one axis as a list of numbers, such as latitudes or forecast times.
 * @param group - Source group location within a readable Zarr store.
 * @param name - Coordinate array name.
 * @param signal - Cancels metadata and chunk reads.
 * @returns Coordinate values in published order and units.
 * @throws {Error} If the coordinate does not have a supported numeric type.
 */
async function readCoordinate(
  group: Location<Readable>,
  name: string,
  signal: AbortSignal,
): Promise<number[]> {
  const array = await open(group.resolve(name), { kind: 'array', signal });

  if (array.shape.length === 1 && array.is('int64')) {
    return Array.from((await get(array, null, { signal })).data, Number);
  }

  if (array.shape.length === 1 && array.is('float64')) {
    return Array.from((await get(array, null, { signal })).data);
  }

  throw new Error(`Dynamical GFS coordinate ${name} is not a supported numeric axis.`);
}

/**
 * Finds the array index of an exact time or grid coordinate.
 * @param values - Numeric coordinates in source order.
 * @param value - Required coordinate in source units.
 * @returns The zero-based source index.
 * @throws {Error} If the value is absent from the axis.
 */
function coordinateIndex(values: readonly number[], value: number): number {
  const index = values.indexOf(value);

  if (index < 0) {
    throw new Error(`Dynamical GFS is missing requested coordinate ${value}.`);
  }

  return index;
}

/** Blends two cached height slices for one wind component and keeps missing values as NaN */
function interpolateWind(
  lower: { data: Float64Array; stride: readonly number[] },
  upper: { data: Float64Array; stride: readonly number[] },
  x: number,
  y: number,
  weight: number,
): number {
  const a = lower.data[y * (lower.stride[0] ?? 0) + x * (lower.stride[1] ?? 0)] ?? NaN;
  const b = upper.data[y * (upper.stride[0] ?? 0) + x * (upper.stride[1] ?? 0)] ?? NaN;
  return a + (b - a) * weight;
}

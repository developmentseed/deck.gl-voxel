import type { ZarrGridSourceOptions } from 'deck.gl-voxel-zarr';

const configuredUrl: unknown = import.meta.env.VITE_ZARR_URL;

/** Dataset root URL supplied through the example's VITE_ZARR_URL environment variable. */
export const STORE_URL = typeof configuredUrl === 'string' ? configuredUrl.trim() : '';

export const FORECAST_COUNT = 49;

/** Display height of one three-hour forecast interval; this is not a physical altitude. */
export const FORECAST_LAYER_HEIGHT_METERS = 30_000;

/** Shared UTC formatting for the forecast slider and hover readout. */
export const forecastTimeFormat = new Intl.DateTimeFormat('en', {
  timeZone: 'UTC',
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  timeZoneName: 'short',
});
const FORECAST_START = Date.UTC(2026, 5, 14);
const FORECAST_STEP_MS = 3 * 3_600_000;
export const SOURCE_MAX_CELLS = 4_000_000;

type Color = readonly [number, number, number];

/** One variable in the shared forecast store. Height represents time, not physical elevation. */
export interface ForecastField {
  readonly id: string;
  readonly label: string;
  readonly unit: string;
  readonly colors: readonly Color[];
  readonly diverging?: boolean;
}

export const fields: readonly ForecastField[] = [
  {
    id: 'soil_moisture',
    label: 'Soil moisture (0–5 cm)',
    unit: 'm³/m³',
    colors: [
      [255, 255, 217],
      [127, 205, 187],
      [29, 145, 192],
      [34, 94, 168],
      [8, 29, 88],
    ],
  },
  {
    id: 'ET',
    label: 'Evapotranspiration',
    unit: 'mm/h',
    colors: [
      [68, 1, 84],
      [59, 82, 139],
      [33, 145, 140],
      [94, 201, 98],
      [253, 231, 37],
    ],
  },
  {
    id: 'LE',
    label: 'Latent heat flux',
    unit: 'W/m²',
    colors: [
      [0, 0, 4],
      [81, 18, 124],
      [183, 55, 121],
      [252, 137, 97],
      [252, 253, 191],
    ],
  },
  {
    id: 'NEE',
    label: 'Net ecosystem exchange',
    unit: 'µmol CO₂/m²/s',
    colors: [
      [142, 1, 82],
      [222, 119, 174],
      [247, 247, 247],
      [127, 188, 65],
      [39, 100, 25],
    ],
    diverging: true,
  },
  {
    id: 'streamflow',
    label: 'Streamflow',
    unit: 'mm/day',
    colors: [
      [247, 251, 255],
      [198, 219, 239],
      [107, 174, 214],
      [33, 113, 181],
      [8, 48, 107],
    ],
  },
  {
    id: 'swe',
    label: 'Snow water equivalent',
    unit: 'm',
    colors: [
      [4, 6, 24],
      [43, 58, 113],
      [72, 125, 163],
      [132, 193, 202],
      [234, 252, 253],
    ],
  },
];

/** Native South America selection used as the camera navigation extent. */
export function sourceOptions(field: ForecastField): ZarrGridSourceOptions {
  return {
    field: field.id,
    adaptive: true,
    layout: {
      axes: ['z', 'y', 'x'],
      origin: [-180, -60, 0],
      spacing: [0.25, 0.25, FORECAST_LAYER_HEIGHT_METERS],
      crs: 'EPSG:4326',
    },
    region: { start: [392, 16, 0], end: [584, 292, FORECAST_COUNT] },
    maxCells: SOURCE_MAX_CELLS,
  };
}

/** Forecast timestamps in UTC for this run's three-hour lead times. */
export function forecastTime(index: number): number {
  return FORECAST_START + index * FORECAST_STEP_MS;
}

/** Builds the variable's color ramp, with opacity increasing away from its transparent values. */
export function transferFunction(field: ForecastField): Uint8Array {
  const result = new Uint8Array(256 * 4);
  for (let index = 0; index < 256; index++) {
    const fraction = index / 255;
    const position = fraction * (field.colors.length - 1);
    const first = field.colors[Math.floor(position)] ?? [0, 0, 0];
    const second =
      field.colors[Math.min(Math.floor(position) + 1, field.colors.length - 1)] ?? first;
    const weight = position % 1;
    const alpha = field.diverging ? Math.abs(2 * fraction - 1) : fraction;
    result.set(
      [
        ...first.map((channel, axis) =>
          Math.round(channel + ((second[axis] ?? channel) - channel) * weight),
        ),
        Math.round(alpha ** 1.5 * 48),
      ],
      index * 4,
    );
  }
  return result;
}

/** Estimates the 2nd–98th percentile range without sorting the entire prepared volume. */
export function valueRange(
  values: Float32Array,
  diverging = false,
): readonly [number, number] | undefined {
  const samples: number[] = [];
  const stride = Math.max(1, Math.floor(values.length / 10_000));
  for (let index = 0; index < values.length; index += stride) {
    const value = values[index];
    if (value !== undefined && Number.isFinite(value)) {
      samples.push(value);
    }
  }
  if (!samples.length) {
    return undefined;
  }
  samples.sort((a, b) => a - b);
  const low = samples[Math.round((samples.length - 1) * 0.02)] ?? 0;
  const high = samples[Math.round((samples.length - 1) * 0.98)] ?? low;
  if (diverging) {
    const extent = Math.max(Math.abs(low), Math.abs(high)) || 1;
    return [-extent, extent];
  }
  return low === high ? [low, low + 1] : [low, high];
}

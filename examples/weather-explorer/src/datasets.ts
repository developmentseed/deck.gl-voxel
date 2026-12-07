import type { ZarrGridSourceOptions } from '@developmentseed/deck.gl-voxel-zarr';

/** Where to load the data and how to show it on the map. */
export interface Dataset {
  /** Stable layer ID and dataset selector value. */
  readonly id: string;
  readonly label: string;

  /** Attribution displayed in the controls. */
  readonly credit: string;

  /** Publisher's dataset documentation. */
  readonly documentationUrl: string;

  /** Zarr store URL opened by ZarrVoxelLayer. */
  readonly storeUrl: string;

  /** Field and geometry selection for a URL-backed Zarr source. */
  readonly sourceOptions?: ZarrGridSourceOptions;

  /** Run coordinate used by the date picker and the stored dimension selected by its index. */
  readonly forecastRuns?: {
    readonly coordinate: string;
    readonly dimension: number;
  };

  /** Initial map center as longitude and latitude in degrees. */
  readonly center: readonly [number, number];

  /** Initial map zoom level. */
  readonly zoom: number;

  /** Initial render mode. Defaults to volume. */
  readonly renderMode?: 'volume' | 'cells' | 'isosurface';

  /** Whether the example offers Cells in the render selector. Defaults to true. */
  readonly showCells?: boolean;

  /** Whether the example offers Isosurface in the render selector. Defaults to true. */
  readonly showIsosurface?: boolean;

  readonly subsurface?: 'ground' | 'ocean';
  readonly pitch?: number;
  readonly bearing?: number;

  /** Native time indices exposed by the example's time slider. */
  readonly frameSelection?: {
    readonly start: number;
    readonly step: number;
    readonly count: number;
  };

  /** How much to stretch height on screen. A value of 1 shows the original height. */
  readonly verticalExaggeration: number;

  /** Optional upper limit for the display exaggeration slider. */
  readonly maxVerticalExaggeration?: number;

  /** Starting density slider value. Higher values make the volume more opaque. */
  readonly density: number;

  /** Time the first frame represents, in milliseconds since the Unix epoch. */
  readonly firstTime?: number;

  /** Hours between consecutive frames. */
  readonly stepHours?: number;

  /** Forecast times displayed along Z instead of physical height. Spacing uses display meters. */
  readonly stackedTime?: {
    readonly startTime: number;
    readonly stepHours: number;
    readonly spacingMeters: number;
    readonly count: number;
  };

  /** Zero-based frame shown when the dataset opens. */
  readonly initialFrame: number;

  /** Data values at the low and high ends of the color table, in the dataset's units. */
  readonly valueRange: readonly [number, number];

  /** How much one slider step changes the surface threshold, in the dataset's units. */
  readonly isovalueStep: number;

  /** Pick colors by value or by height along Z. */
  readonly colorBy: 'z' | 'value';

  /** Color and opacity table with one byte per RGBA channel. Look up opacity by data value. */
  readonly transferFunction: Uint8Array;

  /** Field name shown in the hover readout. */
  readonly valueLabel: string;

  /** Formats a scalar for the hover and isovalue readouts. */
  readonly formatValue: (value: number) => string;
}

const HELENE_URL =
  'https://helene-voxel-329134478190-eu-central-1.s3.eu-central-1.amazonaws.com/era5-helene.zarr';

/** Shared forecast run and physical placement for the GEFS pressure-level examples. */
const GEFS_OPTIONS = {
  adaptive: true,
  layout: {
    axes: [null, null, 'time', 'y', 'x', 'z'],
    origin: [-180.25, 90.25, 0],
    spacing: [0.5, -0.5, 1],
    crs: 'EPSG:4326',
  },
  // Start with the 2024-10-08 00:00 UTC run and keep ensemble member 0.
  fixedDimensionIndices: { 0: 5872, 1: 0 },
  verticalDimension: 'pressure_level',
  verticalCoordinates: 'pressure_level/geopotential_height',
  // North America from 170 W to 40 W and 5 N to 80 N. Keep all 31 pressure levels.
  region: { start: [20, 20, 0], end: [281, 171, 31] },
  // Pressure levels have different heights in each column. Use one-kilometer
  // output layers up to 50 km so volume rendering has evenly spaced heights.
  vertical: { origin: 0, spacing: 1000, count: 50 },
} as const satisfies ZarrGridSourceOptions;

const GEFS_DISPLAY = {
  forecastRuns: { coordinate: 'init_time', dimension: 0 },
  credit: 'NOAA NWS NCEP GEFS data via Dynamical.org (CC BY 4.0).',
  documentationUrl: 'https://dynamical.org/catalog/noaa-gefs-forecast-16-day-0-5-degree-virtual/',
  storeUrl:
    'https://dynamical-noaa-gefs.s3.us-west-2.amazonaws.com/noaa-gefs-forecast-16-day-0-5-degree-virtual/v0.1.0.icechunk',
  frameSelection: { start: 0, step: 1, count: 4 },
  center: [-105, 42],
  zoom: 2.2,
  pitch: 35,
  bearing: 0,
  renderMode: 'volume',
  showCells: false,
  showIsosurface: false,
  verticalExaggeration: 50,
  density: 0.7,
  firstTime: Date.UTC(2024, 9, 8),
  stepHours: 3,
  initialFrame: 0,
  colorBy: 'value',
} as const;

/** Dataset names accepted by the selector. */
export type DatasetId =
  | 'soil'
  | 'chlorophyll'
  | 'helene'
  | 'aifs-temperature'
  | 'gefs-wind'
  | 'gefs-temperature'
  | 'gefs-humidity';

/** Publisher stores with bounded selections and explicit placement for plain Zarr. */
export const datasets: Record<DatasetId, Dataset> = {
  'aifs-temperature': {
    id: 'aifs-temperature',
    label: 'Europe temperature over time (ECMWF AIFS)',
    credit: 'ECMWF AIFS Single data via Dynamical.org (CC BY 4.0).',
    documentationUrl: 'https://dynamical.org/catalog/ecmwf-aifs-single-forecast/',
    storeUrl:
      'https://dynamical-ecmwf-aifs-single.s3.us-west-2.amazonaws.com/ecmwf-aifs-single-forecast/v0.1.0.icechunk',
    sourceOptions: {
      field: 'temperature_2m',
      adaptive: true,
      layout: {
        axes: [null, 'z', 'y', 'x'],
        origin: [-180.125, 90.125, -500],
        spacing: [0.25, -0.25, 1000],
        crs: 'EPSG:4326',
      },
      // Start with the Oct 8 2024 run. The date picker can select another run.
      fixedDimensionIndices: { 0: 760 },
      // Show Europe from 25 W to 45 E and 30 N to 72 N.
      region: { start: [620, 72, 0], end: [901, 241, 61] },
    },
    forecastRuns: { coordinate: 'init_time', dimension: 0 },
    stackedTime: {
      startTime: Date.UTC(2024, 9, 8),
      stepHours: 6,
      spacingMeters: 1000,
      count: 61,
    },
    center: [1.6, 55.3],
    zoom: 2.52,
    pitch: 53,
    bearing: -44,
    renderMode: 'volume',
    showCells: false,
    showIsosurface: false,
    verticalExaggeration: 20,
    density: 0.3,
    initialFrame: 0,
    valueRange: [-20, 35],
    isovalueStep: 1,
    colorBy: 'value',
    transferFunction: new Uint8Array([
      49, 54, 149, 100, 69, 117, 180, 70, 116, 173, 209, 45, 224, 243, 248, 10, 254, 224, 144, 35,
      244, 109, 67, 80, 165, 0, 38, 130,
    ]),
    valueLabel: '2 m temperature',
    formatValue: (value) => `${value.toFixed(1)} °C`,
  },
  'gefs-wind': {
    ...GEFS_DISPLAY,
    id: 'gefs-wind',
    label: 'Eastward wind (31 levels, NOAA GEFS)',
    sourceOptions: { ...GEFS_OPTIONS, field: 'pressure_level/wind_u' },
    valueRange: [-80, 80],
    isovalueStep: 1,
    transferFunction: new Uint8Array([
      33, 102, 172, 160, 103, 169, 207, 80, 209, 229, 240, 8, 247, 247, 247, 0, 253, 219, 199, 8,
      239, 138, 98, 80, 178, 24, 43, 160,
    ]),
    valueLabel: 'Eastward wind',
    formatValue: (value) => `${value.toFixed(1)} m/s`,
  },
  'gefs-temperature': {
    ...GEFS_DISPLAY,
    id: 'gefs-temperature',
    label: 'Temperature (31 levels, NOAA GEFS)',
    sourceOptions: { ...GEFS_OPTIONS, field: 'pressure_level/temperature' },
    valueRange: [-90, 40],
    isovalueStep: 1,
    transferFunction: new Uint8Array([
      49, 54, 149, 100, 69, 117, 180, 70, 116, 173, 209, 45, 224, 243, 248, 10, 254, 224, 144, 35,
      244, 109, 67, 80, 165, 0, 38, 130,
    ]),
    valueLabel: 'Temperature',
    formatValue: (value) => `${value.toFixed(1)} °C`,
  },
  'gefs-humidity': {
    ...GEFS_DISPLAY,
    id: 'gefs-humidity',
    label: 'Relative humidity (31 levels, NOAA GEFS)',
    sourceOptions: { ...GEFS_OPTIONS, field: 'pressure_level/relative_humidity' },
    valueRange: [0, 100],
    isovalueStep: 1,
    transferFunction: new Uint8Array([
      247, 252, 240, 0, 204, 235, 197, 5, 123, 204, 196, 20, 43, 140, 190, 55, 8, 104, 172, 100, 8,
      64, 129, 160,
    ]),
    valueLabel: 'Relative humidity',
    formatValue: (value) => `${value.toFixed(1)}%`,
  },
  soil: {
    id: 'soil',
    label: 'Soil water capacity (HiHydroSoil)',
    credit: 'FutureWater HiHydroSoil v2.0 / Colin Hill on Source Cooperative (CC BY 4.0).',
    documentationUrl: 'https://source.coop/chill/hihydrosoil',
    storeUrl: 'https://data.source.coop/chill/hihydrosoil/v0.1.0.icechunk',
    sourceOptions: {
      field: 'soil_properties/wcavail',
      adaptive: true,
      verticalDimension: 'depth_interval',
      // The store names the depth intervals but does not supply their edge coordinates.
      // These published depths put the six layers below ground. Negative Z goes down.
      verticalBounds: [
        [0, -0.05],
        [-0.05, -0.15],
        [-0.15, -0.3],
        [-0.3, -0.6],
        [-0.6, -1],
        [-1, -2],
      ],
      vertical: { origin: 0, spacing: -0.05, count: 40 },
    },
    center: [-96, 38],
    zoom: 3.5,
    subsurface: 'ground',
    renderMode: 'volume',
    verticalExaggeration: 300000,
    maxVerticalExaggeration: 300000,
    density: 0.5,
    initialFrame: 0,
    valueRange: [0, 0.35],
    isovalueStep: 0.01,
    colorBy: 'value',
    transferFunction: new Uint8Array([
      94, 60, 30, 10, 182, 139, 80, 25, 230, 209, 150, 50, 149, 191, 154, 90, 52, 135, 153, 130, 28,
      74, 124, 180,
    ]),
    valueLabel: 'Available water capacity',
    formatValue: (value) => `${(value * 100).toFixed(1)}%`,
  },
  chlorophyll: {
    id: 'chlorophyll',
    label: 'North Atlantic chlorophyll (CHLA-Z)',
    credit: 'CHLA-Z v1, Fish-PACE Applications User Group. NOAA Open Data.',
    documentationUrl: 'https://source.coop/fish-pace/chla-z',
    storeUrl: 'https://storage.googleapis.com/nmfs_odp_nwfsc/CB/fish-pace-datasets/chla-z/zarr',
    sourceOptions: {
      field: 'CHLA',
      adaptive: true,
      // The published grid has 24 cells per degree. Z is depth in ten-meter steps
      // below sea level rather than an extra time dimension.
      layout: {
        axes: ['time', 'z', 'y', 'x'],
        origin: [-180, 90, 0],
        spacing: [1 / 24, -1 / 24, -10],
        crs: 'EPSG:4326',
      },
      verticalDimension: 'z',
      verticalCoordinates: 'z',
      // Keep the North Atlantic from 80 W to 0 E and 10 N to 70 N.
      region: { start: [2400, 480, 0], end: [4320, 1920, 20] },
      vertical: { origin: 0, spacing: -10, count: 20 },
    },
    frameSelection: { start: 100, step: 1, count: 4 },
    center: [-40, 40],
    zoom: 3.2,
    subsurface: 'ocean',
    renderMode: 'volume',
    verticalExaggeration: 2000,
    density: 0.6,
    initialFrame: 0,
    valueRange: [0, 0.8],
    isovalueStep: 0.01,
    colorBy: 'value',
    transferFunction: new Uint8Array([
      18, 43, 90, 0, 22, 92, 131, 3, 24, 153, 139, 12, 83, 192, 101, 28, 191, 222, 51, 55, 255, 214,
      64, 95,
    ]),
    valueLabel: 'Chlorophyll-a',
    formatValue: (value) => `${value.toFixed(3)} mg/m³`,
  },
  helene: {
    id: 'helene',
    label: 'Helene cloud cover',
    credit: 'Contains modified Copernicus Climate Change Service information (2024).',
    documentationUrl: `${HELENE_URL}/fraction_of_cloud_cover/zarr.json`,
    storeUrl: HELENE_URL,
    sourceOptions: {
      field: 'fraction_of_cloud_cover',
      adaptive: true,
      verticalDimension: 'height',
      verticalCoordinates: 'height',
    },
    center: [-81, 31],
    zoom: 3.5,
    verticalExaggeration: 50,
    density: 1,
    firstTime: Date.UTC(2024, 8, 25),
    stepHours: 1,
    initialFrame: 36,
    valueRange: [0, 1],
    isovalueStep: 0.01,
    colorBy: 'z',
    transferFunction: new Uint8Array([
      68, 1, 84, 0, 59, 82, 139, 0, 33, 145, 140, 12, 94, 201, 98, 35, 253, 231, 37, 75,
    ]),
    valueLabel: 'Cloud cover',
    formatValue: (value) => `${(value * 100).toFixed(0)}%`,
  },
};

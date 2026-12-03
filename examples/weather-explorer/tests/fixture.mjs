/** Dataset code for browser tests. Tests do not request the publisher's store. */
export const datasetModule = `
export const datasets = {
  helene: {
    id: 'helene',
    label: 'Cloud cover',
    credit: 'Generated browser-test fixture',
    documentationUrl: 'https://fixture.invalid',
    storeUrl: new URL('/fixture.zarr', location.href).href,
    sourceOptions: {
      adaptive: new URLSearchParams(location.search).get('adaptive') === '1',
      field: '.',
      layout: {
        axes: ['time', 'z', 'y', 'x'],
        origin: [119.46666666666667, 283.53154657876973, 0],
        spacing: [0.4444444444444442, 0.40103693425561904, 0.007169442226028831],
      },
    },
    center: [-86, 27],
    zoom: 6.2,
    verticalExaggeration: 30,
    density: 0.2,
    firstTime: Date.UTC(2024, 8, 25),
    stepHours: 1,
    initialFrame: 0,
    valueRange: [0, 1],
    isovalueStep: 0.01,
    colorBy: 'z',
    transferFunction: new Uint8Array([
      33, 145, 140, 0, 70, 175, 200, 8, 120, 200, 220, 40, 253, 231, 37, 110,
    ]),
    valueLabel: 'Value',
    formatValue: (value) => value.toFixed(2),
  },
};
datasets['aifs-temperature'] = {
  ...datasets.helene,
  id: 'aifs-temperature',
  label: 'Temperature over time (ECMWF AIFS)',
  showCells: false,
  showIsosurface: false,
  storeUrl: new URL('/forecast.zarr', location.href).href,
  forecastRuns: { coordinate: 'init_time', dimension: 0 },
  sourceOptions: {
    field: 'temperature_2m',
    layout: {
      axes: [null, 'z', 'y', 'x'],
      origin: [-94.125, 35.125, -500],
      spacing: [0.25, -0.25, 1000],
      crs: 'EPSG:4326',
    },
    fixedDimensionIndices: { 0: 1 },
  },
  stackedTime: { startTime: Date.UTC(2024, 9, 8), stepHours: 6, spacingMeters: 1000, count: 16 },
  center: [-86, 27],
  zoom: 4,
};
for (const [id, field] of Object.entries({
  'gefs-wind': 'wind_u',
  'gefs-temperature': 'temperature',
  'gefs-humidity': 'relative_humidity',
})) {
  datasets[id] = {
    ...datasets.helene,
    id,
    label: id,
    storeUrl: new URL('/forecast.zarr', location.href).href,
    forecastRuns: { coordinate: 'init_time', dimension: 0 },
    sourceOptions: {
      field: 'pressure_level/' + field,
      layout: {
        axes: [null, null, 'time', 'z', 'y', 'x'],
        origin: [-94.125, 35.125, 0],
        spacing: [0.25, -0.25, 1000],
        crs: 'EPSG:4326',
      },
      fixedDimensionIndices: { 0: 1, 1: 1 },
    },
    center: [-86, 27],
    zoom: 4,
    firstTime: Date.UTC(2024, 9, 8),
    stepHours: 3,
    showCells: false,
    showIsosurface: false,
  };
}
`;

/** Serves uncompressed Zarr data through Playwright routes for browser tests. */
export function fixtureResponse(path) {
  if (path === '/zarr.json') {
    return {
      json: {
        zarr_format: 3,
        node_type: 'array',
        shape: [4, 16, 64, 64],
        data_type: 'float32',
        dimension_names: ['time', 'z', 'y', 'x'],
        chunk_grid: { name: 'regular', configuration: { chunk_shape: [1, 4, 16, 16] } },
        chunk_key_encoding: { name: 'default', configuration: { separator: '/' } },
        codecs: [{ name: 'bytes', configuration: { endian: 'little' } }],
        fill_value: 0,
        attributes: {},
      },
    };
  }

  const match = /^\/c\/([0-3])\/([0-3])\/([0-3])\/([0-3])$/.exec(path);

  if (!match) {
    return { status: 404 };
  }

  const [, time, cz, cy, cx] = match.map(Number);
  const values = new Float32Array(4 * 16 * 16);

  for (let z = 0; z < 4; z++) {
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 16; x++) {
        const px = (cx * 16 + x + 0.5) / 64;
        const py = (cy * 16 + y + 0.5) / 64;
        const pz = (cz * 4 + z + 0.5) / 16;
        const wave = Math.sin(px * 13 + time * 0.7) * Math.cos(py * 11 - time * 0.4);
        const ridge = Math.exp(-((pz - 0.5 - wave * 0.2) ** 2) * 24);

        values[x + 16 * (y + 16 * z)] = ridge * (0.55 + 0.45 * Math.sin(px * 5 + py * 3) ** 2);
      }
    }
  }

  return { body: Buffer.from(values.buffer), contentType: 'application/octet-stream' };
}

/** A forecast group keeps run coordinates separate from the stacked temperature array. */
export function forecastResponse(path) {
  if (path === '/zarr.json') {
    return { json: { zarr_format: 3, node_type: 'group', attributes: {} } };
  }

  if (path === '/pressure_level/zarr.json') {
    return { json: { zarr_format: 3, node_type: 'group', attributes: {} } };
  }

  if (/^\/pressure_level\/(wind_u|temperature|relative_humidity)\/zarr.json$/.test(path)) {
    const response = fixtureResponse('/zarr.json');

    return {
      json: {
        ...response.json,
        shape: [4, 2, 4, 16, 64, 64],
        dimension_names: ['init_time', 'ensemble_member', 'lead_time', 'z', 'y', 'x'],
        chunk_grid: { name: 'regular', configuration: { chunk_shape: [1, 1, 1, 4, 16, 16] } },
      },
    };
  }

  const forecastChunk =
    /^\/pressure_level\/(wind_u|temperature|relative_humidity)\/c\/([0-3])\/([01])\/([0-3])\/([0-3])\/([0-3])\/([0-3])$/.exec(
      path,
    );

  if (forecastChunk) {
    const [, , , , time, z, y, x] = forecastChunk;

    return fixtureResponse(`/c/${time}/${z}/${y}/${x}`);
  }

  if (path === '/temperature_2m/zarr.json') {
    const response = fixtureResponse('/zarr.json');

    return {
      json: {
        ...response.json,
        dimension_names: ['init_time', 'lead_time', 'latitude', 'longitude'],
      },
    };
  }

  if (path.startsWith('/temperature_2m/c/')) {
    return fixtureResponse(path.slice('/temperature_2m'.length));
  }

  if (path === '/init_time/zarr.json') {
    return {
      json: {
        zarr_format: 3,
        node_type: 'array',
        shape: [4],
        dimension_names: ['init_time'],
        data_type: 'int64',
        chunk_grid: { name: 'regular', configuration: { chunk_shape: [4] } },
        chunk_key_encoding: { name: 'default', configuration: { separator: '/' } },
        codecs: [{ name: 'bytes', configuration: { endian: 'little' } }],
        fill_value: 0,
        attributes: { units: 'seconds since 1970-01-01' },
      },
    };
  }

  if (path === '/init_time/c/0') {
    const seconds = [
      Date.UTC(2024, 9, 7, 18),
      Date.UTC(2024, 9, 8),
      Date.UTC(2024, 9, 8, 6),
      Date.UTC(2024, 9, 9),
    ];
    const values = BigInt64Array.from(seconds, (time) => BigInt(time / 1000));

    return { body: Buffer.from(values.buffer), contentType: 'application/octet-stream' };
  }

  return { status: 404 };
}

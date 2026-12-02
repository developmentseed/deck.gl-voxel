/** Dataset code for browser tests. Tests do not request the publisher's store. */
export const datasetModule = `
export const datasets = {
  helene: {
    id: 'helene',
    description: 'Cloud cover',
    credit: 'Generated browser-test fixture',
    source: 'https://fixture.invalid',
    dataSource: new URL('/fixture.zarr', location.href).href,
    sourceOptions: {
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

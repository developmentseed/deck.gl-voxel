import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readCoordinateMetadata, readCoordinateRole } from '../dist/arrays/coordinate-metadata.js';
import { readValueMetadata } from '../dist/arrays/value-decoding.js';
import { getRegularVerticalAxis } from '../dist/grid-preparation/vertical-coordinates.js';
import {
  openZarrField,
  openZarrStore,
  readFieldMetadata,
  readVerticalValues,
} from '../dist/index.js';

const encode = (value) => new TextEncoder().encode(JSON.stringify(value));
const group = (attributes = {}) => ({ zarr_format: 3, node_type: 'group', attributes });
function array(shape, names, attributes = {}, dtype = 'float32') {
  return {
    zarr_format: 3,
    node_type: 'array',
    shape,
    data_type: dtype,
    dimension_names: names,
    chunk_grid: { name: 'regular', configuration: { chunk_shape: shape } },
    chunk_key_encoding: { name: 'default', configuration: { separator: '/' } },
    fill_value: 0,
    codecs: [{ name: 'bytes', configuration: { endian: 'little' } }],
    attributes,
  };
}
async function fixture(nodes, chunks = {}) {
  const files = new Map([
    ['/zarr.json', encode(group())],
    ...Object.entries(nodes).map(([path, value]) => [`/${path}/zarr.json`, encode(value)]),
    ...Object.entries(chunks).map(([path, values]) => [`/${path}`, new Uint8Array(values.buffer)]),
  ]);
  const reads = [];
  const store = await openZarrStore({
    async get(path, options) {
      options?.signal?.throwIfAborted();
      reads.push(path);

      return files.get(path);
    },
  });

  return { store, reads, files, field: (path) => openZarrField(store, { field: path }) };
}

test('CF metadata resolves axis roles and packing without reading any chunks', async () => {
  const data = await fixture({
    temperature: array(
      [2, 3, 2, 2, 2],
      ['member', 'time', 'depth', 'lat', 'lon'],
      {
        units: 'K',
        scale_factor: 0.5,
        add_offset: 250,
        _FillValue: -9999,
        missing_value: [-9998, -9999],
        valid_range: [0, 1000],
      },
      'int16',
    ),
    time: array(
      [3],
      ['time'],
      { standard_name: 'time', units: 'hours since 2024-01-01', calendar: '360_day' },
      'float64',
    ),
    depth: array([2], ['depth'], {
      standard_name: 'depth',
      units: 'cm',
      positive: 'down',
      bounds: 'depth_bounds',
    }),
    lat: array([2], ['lat'], { units: 'degrees_north' }),
    lon: array([2], ['lon'], { standard_name: 'longitude', units: 'degrees_east' }),
  });
  const metadata = await readFieldMetadata(await data.field('temperature'));

  assert.deepEqual(
    metadata.dimensions.map((dimension) => dimension.role),
    [null, 'time', 'z', 'y', 'x'],
  );
  assert.equal(metadata.array.dtype, 'int16');
  assert.deepEqual(metadata.values, {
    units: 'K',
    scaleFactor: 0.5,
    addOffset: 250,
    fillValue: 0,
    missingValues: [-9999, -9998],
    validMin: 0,
    validMax: 1000,
  });

  const depth = metadata.coordinates.find((coordinate) => coordinate.role === 'z');

  assert.equal(depth.positive, 'down');
  assert.equal(depth.boundsPath, '/depth_bounds');
  assert.equal(
    metadata.coordinates.find((coordinate) => coordinate.role === 'time').array.attrs.calendar,
    '360_day',
  );
  assert.ok(data.reads.every((path) => !path.includes('/c/')));
});

test('GeoZarr metadata uses shared utilities while callers choose a declared resolution', async () => {
  const attrs = {
    'proj:code': 'EPSG:3857',
    'spatial:dimensions': ['y', 'x'],
    multiscales: {
      layout: [
        { asset: '0', 'spatial:shape': [4, 4], 'spatial:transform': [1, 0, 0, 0, -1, 4] },
        { asset: '1', 'spatial:shape': [2, 2], 'spatial:transform': [2, 0, 0, 0, -2, 4] },
      ],
    },
  };
  const data = await fixture({
    cloud: group(attrs),
    'cloud/0': array([2, 4, 4], ['z', 'y', 'x']),
    'cloud/1': array([2, 2, 2], ['z', 'y', 'x']),
    'cloud/z': array([2], ['z'], { units: 'm', positive: 'up' }),
  });
  const node = await data.field('cloud');

  for (const [defaultLevel, expected] of [
    ['finest', '0'],
    ['coarsest', '1'],
  ]) {
    const metadata = await readFieldMetadata(node, { defaultLevel, verticalCoordinates: 'z' });

    assert.equal(metadata.level.path, expected);
    assert.equal(metadata.geoZarr.crs.code, 'EPSG:3857');
    assert.deepEqual(
      metadata.dimensions.map((dimension) => dimension.role),
      ['z', 'y', 'x'],
    );
    assert.ok(data.reads.every((path) => !path.includes('/c/')));
  }

  await assert.rejects(readFieldMetadata(node, { levelPath: 'missing' }), /does not exist/);
});

test('per-column physical heights remain lazy and model indices do not become heights', async () => {
  const data = await fixture({
    temperature: array([2, 3, 2, 2], ['time', 'level', 'lat', 'lon'], { coordinates: 'height' }),
    level: array([3], ['level'], { axis: 'Z', units: 'hPa' }),
    height: array([2, 3, 2, 2], ['time', 'level', 'lat', 'lon'], {
      standard_name: 'height',
      units: 'm',
    }),
    time: array([2], ['time'], { axis: 'T', units: 'hours since 2024-01-01' }),
    lat: array([2], ['lat'], { axis: 'Y', units: 'degrees_north' }),
    lon: array([2], ['lon'], { axis: 'X', units: 'degrees_east' }),
  });
  const metadata = await readFieldMetadata(await data.field('temperature'), {
    verticalDimension: 'level',
    verticalCoordinates: 'height',
  });
  const height = metadata.coordinates.find((coordinate) => coordinate.role === 'z');

  assert.deepEqual(height.array.shape, [2, 3, 2, 2]);
  assert.ok(data.reads.every((path) => !path.includes('/c/')));
  await assert.rejects(readVerticalValues(height), /one-dimensional/);
  await assert.rejects(readFieldMetadata(await data.field('temperature')), /physical.height/);
});

test('GeoZarr reads non-spatial dimension coordinates without guessing their names', async () => {
  const data = await fixture({
    values: array([3, 2, 2], ['valid_time', 'y', 'x'], {
      'proj:code': 'EPSG:4326',
      'spatial:dimensions': ['y', 'x'],
      'spatial:shape': [2, 2],
      'spatial:transform': [1, 0, 0, 0, -1, 2],
    }),
    valid_time: array([3], ['valid_time'], {
      standard_name: 'time',
      units: 'hours since 2024-01-01',
    }),
  });
  const metadata = await readFieldMetadata(await data.field('values'));

  assert.deepEqual(
    metadata.dimensions.map((dimension) => dimension.role),
    ['time', 'y', 'x'],
  );
  assert.equal(metadata.coordinates[0].array.path, '/valid_time');
  assert.ok(data.reads.every((path) => !path.includes('/c/')));
  assert.ok(data.reads.every((path) => !/^\/[xy]\//.test(path)));
});

test('one-dimensional auxiliary coordinates must belong to a matching field dimension', async () => {
  const data = await fixture({
    values: array([2], ['z'], { coordinates: 'height' }),
    height: array([2], ['other'], { standard_name: 'height', units: 'm' }),
  });

  await assert.rejects(
    readFieldMetadata(await data.field('values')),
    /matching named field dimensions/,
  );
  await assert.rejects(
    readFieldMetadata(await data.field('values'), {
      verticalDimension: 'z',
      verticalCoordinates: 'height',
    }),
    /matching named field dimensions/,
  );
  assert.ok(data.reads.every((path) => !path.includes('/c/')));
});

test('a supplied physical height replaces model coordinates even in the auxiliary list', async () => {
  const data = await fixture({
    values: array([3, 2], ['level', 'x'], { coordinates: 'level height' }),
    level: array([3], ['level'], { axis: 'Z', units: 'hPa' }),
    height: array([3, 2], ['level', 'x'], { standard_name: 'height', units: 'm' }),
  });
  const metadata = await readFieldMetadata(await data.field('values'), {
    verticalDimension: 'level',
    verticalCoordinates: 'height',
  });

  assert.deepEqual(
    metadata.dimensions.map((dimension) => dimension.role),
    ['z', null],
  );
  assert.deepEqual(
    metadata.coordinates.map((coordinate) => coordinate.array.path),
    ['/height'],
  );
  assert.ok(data.reads.every((path) => !path.includes('/c/')));
});

test('an explicit vertical role associates an unnamed coordinate without guessing dimensions', async () => {
  const data = await fixture({
    values: array([3, 2, 2], undefined),
    height: array([3], undefined, { units: 'm' }),
  });
  const metadata = await readFieldMetadata(await data.field('values'), {
    axes: ['z', 'y', 'x'],
    verticalCoordinates: 'height',
  });

  assert.equal(metadata.coordinates[0].role, 'z');
  assert.ok(data.reads.every((path) => !path.includes('/c/')));
  data.files.set('/height/zarr.json', encode(array([4], undefined, { units: 'm' })));
  await assert.rejects(
    readFieldMetadata(await data.field('values'), {
      axes: ['z', 'y', 'x'],
      verticalCoordinates: 'height',
    }),
    /does not match its field dimension/,
  );
});

test('packed depth centers convert to positive-up meters before regular geometry is derived', async () => {
  const data = await fixture(
    {
      depth: array(
        [3],
        ['depth'],
        {
          units: 'cm',
          positive: 'down',
          scale_factor: 2,
          add_offset: 10,
        },
        'int16',
      ),
    },
    { 'depth/c/0': new Int16Array([100, 200, 300]) },
  );
  const coordinate = readCoordinateMetadata(await data.field('depth'), { role: 'z' });
  const values = await readVerticalValues(coordinate);

  assert.ok(Math.abs(values[0] + 2.1) < 1e-10);
  assert.ok(Math.abs(values[2] + 6.1) < 1e-10);

  const axis = getRegularVerticalAxis({
    layout: 'axis',
    centers: await readVerticalValues(coordinate),
  });

  assert.ok(Math.abs(axis.origin + 1.1) < 1e-10);
  assert.ok(Math.abs(axis.spacing + 2) < 1e-10);
  assert.equal(axis.count, 3);
});

test('irregular and descending depth axes keep their physical positions', async () => {
  for (const source of [
    [0, 5, 30],
    [30, 5, 0],
  ]) {
    const data = await fixture(
      { depth: array([3], ['depth'], { standard_name: 'depth', units: 'm' }, 'float64') },
      {
        'depth/c/0': new Float64Array(source),
      },
    );
    const coordinate = readCoordinateMetadata(await data.field('depth'));

    assert.deepEqual(
      [...(await readVerticalValues(coordinate))],
      source.map((value) => -value),
    );
    assert.equal(
      getRegularVerticalAxis({ layout: 'axis', centers: await readVerticalValues(coordinate) }),
      undefined,
    );
  }
});

test('regular depth keeps its direction at a zero cell edge', async () => {
  const data = await fixture(
    { depth: array([2], ['depth'], { standard_name: 'depth', units: 'm' }) },
    {
      'depth/c/0': new Float32Array([5, 15]),
    },
  );
  const coordinate = readCoordinateMetadata(await data.field('depth'));
  const axis = getRegularVerticalAxis({
    layout: 'axis',
    centers: await readVerticalValues(coordinate),
  });

  assert.equal(axis.origin, 0);
  assert.equal(axis.spacing, -10);
});

test('coordinate values allow zero and reject missing or repeated positions', async () => {
  for (const values of [
    [0, 1],
    [0, 0],
    [0, Number.NaN],
  ]) {
    const data = await fixture(
      { height: array([2], ['height'], { standard_name: 'height', units: 'm' }) },
      {
        'height/c/0': new Float32Array(values),
      },
    );
    const coordinate = readCoordinateMetadata(await data.field('height'));

    if (values[1] === 1) {
      assert.deepEqual([...(await readVerticalValues(coordinate))], [0, 1]);
    } else {
      await assert.rejects(readVerticalValues(coordinate), /finite and strictly monotonic/);
    }
  }
});

test('multidimensional height references must match named field dimensions', async () => {
  const data = await fixture({
    values: array([2, 3], ['z', 'x'], { coordinates: 'height' }),
    height: array([2, 4], ['z', 'x'], { standard_name: 'height', units: 'm' }),
  });

  await assert.rejects(
    readFieldMetadata(await data.field('values'), { axes: ['z', 'x'] }),
    /matching named field dimensions/,
  );
  assert.ok(data.reads.every((path) => !path.includes('/c/')));
});

test('missing coordinates are rejected before packing and zero fill values stay valid', async () => {
  const data = await fixture(
    { height: array([2], ['height'], { units: 'm', _FillValue: -9, scale_factor: 2 }) },
    {
      'height/c/0': new Float32Array([0, -9]),
    },
  );
  const node = await data.field('height');
  const coordinate = readCoordinateMetadata(node, { role: 'z' });

  await assert.rejects(readVerticalValues(coordinate), /missing values/);
  assert.deepEqual(readValueMetadata(node).missingValues, [-9]);
  assert.equal(readValueMetadata(node).fillValue, 0);
});

test('float32 coordinate markers match the stored precision', async () => {
  const data = await fixture(
    { height: array([2], ['height'], { units: 'm', _FillValue: 1.1 }) },
    { 'height/c/0': new Float32Array([0, 1.1]) },
  );
  const coordinate = readCoordinateMetadata(await data.field('height'), { role: 'z' });

  await assert.rejects(readVerticalValues(coordinate), /missing values/);
});

test('unsupported physical coordinates and inconsistent role metadata fail explicitly', async () => {
  assert.throws(() => readCoordinateRole({ axis: 'X', standard_name: 'latitude' }), /disagrees/);
  assert.throws(() => readCoordinateRole({ axis: 'Q' }), /CF coordinate axis/);

  for (const attrs of [
    { axis: 'Z', units: 'Mm' },
    { axis: 'Z', units: 'constructor' },
    { axis: 'Z', units: 'hPa' },
    { standard_name: 'air_pressure', units: 'Pa' },
    { axis: 'Z', units: '1', formula_terms: 'a: a b: b' },
  ]) {
    const data = await fixture({ level: array([2], ['level'], attrs) });
    const node = await data.field('level');

    assert.throws(() => readCoordinateMetadata(node), /physical.height/);
    assert.ok(data.reads.every((path) => !path.includes('/c/')));
  }
});

test('explicit roles work for unnamed arrays and do not trigger coordinate guessing', async () => {
  const metadata = array([2, 2, 2], undefined);
  const data = await fixture({ values: metadata });
  const field = await readFieldMetadata(await data.field('values'), { axes: ['z', 'y', 'x'] });

  assert.deepEqual(
    field.dimensions.map((dimension) => dimension.role),
    ['z', 'y', 'x'],
  );
  assert.deepEqual(field.coordinates, []);
});

test('invalid dimension names and coordinate sizes fail before scalar reads', async () => {
  const data = await fixture({
    values: array([2, 2], ['latitude', 'longitude']),
    latitude: array([3], ['latitude'], { units: 'degrees_north' }),
    longitude: array([2], ['longitude'], { units: 'degrees_east' }),
    duplicate: array([2, 2], ['x', 'x']),
  });

  await assert.rejects(readFieldMetadata(await data.field('values')), /does not match/);
  await assert.rejects(readFieldMetadata(await data.field('duplicate')), /unique/);
  assert.ok(data.reads.every((path) => !path.includes('/c/')));
});

test('malformed value metadata is rejected without decoding scalar chunks', async () => {
  for (const attrs of [
    { scale_factor: '2' },
    { add_offset: '0' },
    { valid_range: [3, 1] },
    { valid_range: [0, 2], valid_min: 0 },
    { missing_value: 'bad' },
  ]) {
    const data = await fixture({ values: array([2], ['x'], attrs) });
    const node = await data.field('values');

    assert.throws(() => readValueMetadata(node), /scale_factor|add_offset|valid|missing_value/);
    assert.ok(data.reads.every((path) => !path.includes('/c/')));
  }
});

test('Xarray floating-point fill markers are decoded from metadata without reading chunks', async () => {
  const encodedMarker = (value) => {
    const bytes = Buffer.alloc(8);

    bytes.writeDoubleLE(value);

    return bytes.toString('base64');
  };

  for (const dtype of ['float32', 'float64']) {
    for (const marker of [-9999, Number.NaN]) {
      const data = await fixture({
        values: array([2], ['height'], { _FillValue: encodedMarker(marker) }, dtype),
      });
      const metadata = await readFieldMetadata(await data.field('values'));

      assert.deepEqual(metadata.values.missingValues, [marker]);
      assert.equal(metadata.values.fillValue, 0);
      assert.ok(data.reads.every((path) => !path.includes('/c/')));
    }
  }

  for (const [dtype, marker] of [
    ['float32', 'invalid'],
    ['float64', Buffer.from('short').toString('base64')],
    ['int16', encodedMarker(-9)],
  ]) {
    const data = await fixture({ values: array([2], ['height'], { _FillValue: marker }, dtype) });

    await assert.rejects(
      readFieldMetadata(await data.field('values')),
      /numeric missing-value markers/,
    );
  }
});

test('metadata opening does not retain its signal for later coordinate reads', async () => {
  const data = await fixture(
    {
      values: array([2], ['height']),
      height: array([2], ['height'], { standard_name: 'height', units: 'km' }),
    },
    { 'height/c/0': new Float32Array([1, 2]) },
  );
  const opening = new AbortController();
  const metadata = await readFieldMetadata(await data.field('values'), { signal: opening.signal });

  opening.abort();
  assert.deepEqual([...(await readVerticalValues(metadata.coordinates[0]))], [1000, 2000]);
});

test('v2 dimension attributes use the same coordinate interpretation', async () => {
  const numeric = (shape, dtype = '<f4') => ({
    zarr_format: 2,
    shape,
    chunks: shape,
    dtype,
    compressor: null,
    filters: null,
    fill_value: 0,
    order: 'C',
  });
  const files = new Map([
    ['/.zgroup', encode({ zarr_format: 2 })],
    ['/.zattrs', encode({})],
    ['/value/.zarray', encode(numeric([2, 2, 2]))],
    ['/value/.zattrs', encode({ _ARRAY_DIMENSIONS: ['depth', 'lat', 'lon'] })],
    ['/depth/.zarray', encode(numeric([2]))],
    [
      '/depth/.zattrs',
      encode({ _ARRAY_DIMENSIONS: ['depth'], standard_name: 'depth', units: 'm' }),
    ],
    ['/lat/.zarray', encode(numeric([2]))],
    ['/lat/.zattrs', encode({ _ARRAY_DIMENSIONS: ['lat'], units: 'degreesN' })],
    ['/lon/.zarray', encode(numeric([2]))],
    ['/lon/.zattrs', encode({ _ARRAY_DIMENSIONS: ['lon'], units: 'degreesE' })],
  ]);
  const store = await openZarrStore(files);
  const metadata = await readFieldMetadata(await openZarrField(store, { field: 'value' }));

  assert.deepEqual(
    metadata.dimensions.map((dimension) => dimension.role),
    ['z', 'y', 'x'],
  );
});

test('legacy v3 dimension attributes remain supported while native names take precedence', async () => {
  const data = await fixture({
    legacy: array([2, 1, 1], undefined, { _ARRAY_DIMENSIONS: ['depth', 'lat', 'lon'] }),
    native: array([2, 1, 1], ['depth', 'lat', 'lon'], { _ARRAY_DIMENSIONS: ['ignored'] }),
    depth: array([2], undefined, {
      _ARRAY_DIMENSIONS: ['depth'],
      standard_name: 'depth',
      units: 'm',
    }),
    lat: array([1], ['lat'], { units: 'degrees_north' }),
    lon: array([1], ['lon'], { units: 'degrees_east' }),
  });

  for (const path of ['legacy', 'native']) {
    const metadata = await readFieldMetadata(await data.field(path));

    assert.deepEqual(
      metadata.dimensions.map((dimension) => dimension.name),
      ['depth', 'lat', 'lon'],
    );
    assert.deepEqual(
      metadata.dimensions.map((dimension) => dimension.role),
      ['z', 'y', 'x'],
    );
  }

  assert.ok(data.reads.every((path) => !path.includes('/c/')));
});

test('coordinate metadata cancellation reaches the request and keeps its reason', async () => {
  const controller = new AbortController();
  let start;
  const started = new Promise((resolve) => {
    start = resolve;
  });
  const store = await openZarrStore({
    async get(path, options) {
      if (path === '/zarr.json') {
        return encode(group());
      }

      if (path === '/value/zarr.json') {
        return encode(array([2], ['height']));
      }

      if (path !== '/height/zarr.json') {
        return undefined;
      }

      start();

      return new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(options.signal.reason), {
          once: true,
        });
      });
    },
  });
  const field = await openZarrField(store, { field: 'value' });
  const metadata = readFieldMetadata(field, { signal: controller.signal });
  const reason = new Error('Coordinate metadata cancelled');
  const rejected = assert.rejects(metadata, (error) => error === reason);

  await started;
  controller.abort(reason);
  await rejected;
});

test('GeoZarr physical interval overrides skip string depth labels and retain the stored map placement', async () => {
  const data = await fixture({
    values: array([2, 2, 2], ['depth_interval', 'y', 'x']),
    depth_interval: array(
      [2],
      ['depth_interval'],
      {},
      { name: 'fixed_length_utf32', configuration: { length_bytes: 28 } },
    ),
  });

  data.files.set(
    '/zarr.json',
    encode(
      group({
        'proj:epsg': 4326,
        'spatial:dimensions': ['y', 'x'],
        'spatial:shape': [2, 2],
        'spatial:transform': [1, 0, -10, 0, -1, 50],
      }),
    ),
  );

  const metadata = await readFieldMetadata(await data.field('values'), {
    verticalDimension: 'depth_interval',
    verticalBounds: [
      [0, -0.05],
      [-0.05, -0.15],
    ],
  });

  assert.equal(metadata.geoZarr.crs.code, 'EPSG:4326');
  assert.deepEqual(metadata.level.affine, [1, 0, -10, 0, -1, 50]);
  assert.deepEqual(
    metadata.dimensions.map((dimension) => dimension.role),
    ['z', 'y', 'x'],
  );
  assert.equal(data.reads.includes('/depth_interval/zarr.json'), false);

  await assert.rejects(
    readFieldMetadata(await data.field('values'), {
      verticalDimension: 'depth_interval',
      verticalCoordinates: 'depth_interval',
      verticalBounds: [
        [0, -0.05],
        [-0.05, -0.15],
      ],
    }),
    /either physical coordinate arrays or explicit vertical bounds/,
  );
});

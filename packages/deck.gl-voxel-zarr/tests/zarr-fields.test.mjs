import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IcechunkStore } from 'icechunk-js';
import {
  defineArrayExtension,
  defineStoreExtension,
  NotFoundError,
  root,
  withConsolidatedMetadata,
} from 'zarrita';
import {
  discoverMultiscaleFields,
  discoverZarrFields,
  openZarrField,
  openZarrStore,
  openZarrVolumeReader,
} from '../dist/index.js';
import { readGeoZarrAttributes } from '../dist/zarr/geozarr-metadata.js';

const encode = (value) => new TextEncoder().encode(JSON.stringify(value));
const group = (attributes = {}) => ({ zarr_format: 3, node_type: 'group', attributes });
const multiscale = () => group({ multiscales: { layout: [{ asset: '0' }, { asset: '1' }] } });
const array = (dataType = 'float32', shape = [1, 1, 1]) => ({
  zarr_format: 3,
  node_type: 'array',
  shape,
  data_type: dataType,
  chunk_grid: { name: 'regular', configuration: { chunk_shape: shape } },
  chunk_key_encoding: { name: 'default', configuration: { separator: '/' } },
  codecs: [{ name: 'bytes', configuration: { endian: 'little' } }],
  fill_value: 0,
  attributes: {},
});

function fixture(nodes, { consolidated = true, listPaths } = {}) {
  const root = group();
  if (consolidated) {
    root.consolidated_metadata = { kind: 'inline', must_understand: false, metadata: nodes };
  }
  const files = new Map([
    ['/zarr.json', encode(root)],
    ...Object.entries(nodes).map(([path, metadata]) => [`/${path}/zarr.json`, encode(metadata)]),
  ]);
  const reads = [];
  const source = {
    async get(path, options) {
      options?.signal?.throwIfAborted();
      reads.push(path);
      assert.ok(!path.includes('/c/'), 'Discovery must not read array chunks');
      return files.get(path);
    },
    ...(listPaths && { listPaths }),
  };
  return { source, files, reads };
}

test('v3 discovery reads only the consolidated root and keeps source numeric types', async () => {
  const data = fixture({ temperature: array('int16'), humidity: array('float64') });
  const store = await openZarrStore(data.source);
  const fields = await discoverZarrFields(store);

  assert.deepEqual(
    fields.map((field) => [field.path, field.dtype]),
    [
      ['/temperature', 'int16'],
      ['/humidity', 'float64'],
    ],
  );
  assert.deepEqual(data.reads, ['/zarr.json']);
});

test('multiscale groups are listed once without their levels or helper arrays', async () => {
  const data = fixture({
    cloud: multiscale(),
    'cloud/0': array(),
    'cloud/1': array(),
    'cloud/height': array('float32', [1]),
    temperature: array(),
  });
  const fields = await discoverZarrFields(await openZarrStore(data.source));
  assert.deepEqual(
    fields.map((field) => [field.path, field.kind]),
    [
      ['/cloud', 'group'],
      ['/temperature', 'array'],
    ],
  );
  assert.deepEqual(data.reads, ['/zarr.json']);
});

test('root arrays and root multiscale groups can be selected without a path listing', async () => {
  for (const metadata of [array(), multiscale()]) {
    const store = await openZarrStore(new Map([['/zarr.json', encode(metadata)]]));
    const fields = await discoverZarrFields(store);
    assert.equal(fields.length, 1);
    assert.equal(fields[0].path, '/');
    assert.equal((await openZarrField(store)).kind, metadata.node_type);
  }
});

test('discovery keeps listing order when levels appear before their field groups', async () => {
  const data = fixture({
    'beta/0': array(),
    beta: multiscale(),
    'alpha/0': array(),
    alpha: multiscale(),
  });
  const fields = await discoverZarrFields(await openZarrStore(data.source));
  assert.deepEqual(
    fields.map((field) => field.path),
    ['/beta', '/alpha'],
  );
  assert.deepEqual(data.reads, ['/zarr.json']);
});

test('an explicit field works without listing and normalizes trailing slashes', async () => {
  const data = fixture({ temperature: array() }, { consolidated: false });
  const store = await openZarrStore(data.source);
  const field = await openZarrField(store, { field: '/temperature/' });
  assert.equal(field.path, '/temperature');
  assert.deepEqual(data.reads, ['/zarr.json', '/temperature/zarr.json']);
  await assert.rejects(
    openZarrField(store),
    /requires consolidated metadata or a store path listing/,
  );
  await assert.rejects(openZarrField(store, { field: '.' }), /not a multiscale field/);
});

test('an exact discovery path does not enumerate unrelated fields', async () => {
  for (const capability of ['contents', 'listPaths']) {
    const data = fixture(
      { cloud: multiscale(), 'cloud/0': array(), unrelated: array() },
      { consolidated: false },
    );
    const store = await openZarrStore({
      ...data.source,
      [capability]: () => assert.fail('Exact field selection must not enumerate paths'),
    });
    const fields = await discoverZarrFields(store, { path: 'cloud' });
    assert.deepEqual(
      fields.map((field) => field.path),
      ['/cloud'],
    );
    assert.deepEqual(data.reads, ['/zarr.json', '/cloud/zarr.json']);
  }
});

test('an exact field request preserves failures instead of falling back to enumeration', async () => {
  for (const failure of [new Error('HTTP 403'), new SyntaxError('Invalid field metadata')]) {
    const store = await openZarrStore({
      async get(path) {
        if (path === '/zarr.json') {
          return encode(group());
        }
        throw failure;
      },
      listPaths: () => assert.fail('A failed field request must not trigger enumeration'),
    });
    await assert.rejects(
      discoverZarrFields(store, { path: 'cloud' }),
      (error) => error === failure,
    );
  }
});

test('selected arrays inherit only direct-parent map metadata and keep their own overrides', async () => {
  const transform = [1, 0, -1, 0, -1, 1];
  const data = fixture({
    parent: group({
      'proj:wkt2': 'parent CRS',
      'spatial:dimensions': ['y', 'x'],
      'spatial:transform': [2, 0, 0, 0, -2, 0],
      units: 'parent units',
    }),
    'parent/temperature': {
      ...array(),
      attributes: { 'proj:code': 'EPSG:4326', 'spatial:transform': transform, units: 'K' },
    },
  });
  const store = await openZarrStore(data.source);
  const field = await openZarrField(store, { field: 'parent/temperature' });
  const attributes = await readGeoZarrAttributes(root(field.store), field, {});
  assert.deepEqual(attributes, {
    'spatial:dimensions': ['y', 'x'],
    'spatial:transform': transform,
    'proj:code': 'EPSG:4326',
    units: 'K',
  });
  assert.deepEqual(data.reads, ['/zarr.json']);
});

test('parent metadata lookup stops at the direct parent and tolerates omitted array attributes', async () => {
  const metadata = array();
  delete metadata.attributes;
  const data = fixture({ parent: group(), 'parent/temperature': metadata });
  const rootMetadata = JSON.parse(new TextDecoder().decode(data.files.get('/zarr.json')));
  rootMetadata.attributes = { 'proj:code': 'EPSG:4326', 'spatial:dimensions': ['y', 'x'] };
  data.files.set('/zarr.json', encode(rootMetadata));
  const field = await openZarrField(await openZarrStore(data.source), {
    field: 'parent/temperature',
  });
  assert.deepEqual(await readGeoZarrAttributes(root(field.store), field, {}), {});
});

test('ordinary groups with omitted attributes do not break field discovery', async () => {
  const data = fixture({
    container: { zarr_format: 3, node_type: 'group' },
    'container/temperature': array(),
  });
  const fields = await discoverZarrFields(await openZarrStore(data.source));
  assert.deepEqual(
    fields.map((field) => field.path),
    ['/container/temperature'],
  );
});

test('selection uses the only field and reports every candidate when it is ambiguous', async () => {
  const single = fixture({ temperature: array() });
  assert.equal((await openZarrField(await openZarrStore(single.source))).path, '/temperature');

  const ambiguous = fixture({ temperature: array(), height: array('float32', [1]) });
  const store = await openZarrStore(ambiguous.source);
  await assert.rejects(
    openZarrField(store),
    /Multiple Zarr fields.*\/temperature.*\/height.*Set field/,
  );
  assert.equal((await openZarrField(store, { field: 'temperature' })).path, '/temperature');
  await assert.rejects(openZarrField(await openZarrStore(fixture({}).source)), /No Zarr fields/);
});

test('an explicit missing field rejects instead of selecting a different field', async () => {
  const data = fixture({ temperature: array() });
  const store = await openZarrStore(data.source);
  await assert.rejects(openZarrField(store, { field: 'missing' }), NotFoundError);
  assert.deepEqual(data.reads, ['/zarr.json', '/missing/zarr.json']);
});

test('known paths are deduplicated and discovery respects group boundaries', async () => {
  const data = fixture(
    {
      'survey/cloud': multiscale(),
      'survey/cloud/0': array(),
      'survey-other/temperature': array(),
    },
    {
      consolidated: false,
      listPaths: () => [
        'survey/cloud/',
        '/survey/cloud',
        '/survey/cloud/0',
        '/survey-other/temperature',
      ],
    },
  );
  const fields = await discoverZarrFields(await openZarrStore(data.source), { path: '/survey/' });
  assert.deepEqual(
    fields.map((field) => field.path),
    ['/survey/cloud'],
  );
  assert.ok(!data.reads.includes('/.zmetadata'));
});

test('Icechunk node listing enables discovery without consolidated metadata', async (context) => {
  const data = fixture(
    { cloud: multiscale(), 'cloud/0': array(), temperature: array() },
    {
      consolidated: false,
    },
  );
  context.mock.method(IcechunkStore, 'open', async () => ({
    get: data.source.get,
    listNodes: () => ['/', '/cloud', '/cloud/0', '/temperature'].map((path) => ({ path })),
  }));
  const store = await openZarrStore('https://fixture.test/weather.icechunk');
  assert.deepEqual(
    (await discoverZarrFields(store)).map((field) => field.path),
    ['/cloud', '/temperature'],
  );
  assert.deepEqual(
    (await discoverMultiscaleFields(store)).map((field) => field.path),
    ['cloud'],
  );
  assert.ok(!data.reads.includes('/.zmetadata'));
});

test('backend paths supplement a partial consolidated metadata', async () => {
  const temperature = array();
  const data = fixture(
    { temperature, humidity: array() },
    { listPaths: () => ['/temperature', '/humidity'] },
  );
  data.files.set(
    '/zarr.json',
    encode({
      ...group(),
      consolidated_metadata: { kind: 'inline', must_understand: false, metadata: { temperature } },
    }),
  );
  const fields = await discoverZarrFields(await openZarrStore(data.source));
  assert.deepEqual(
    fields.map((field) => field.path),
    ['/temperature', '/humidity'],
  );
  assert.deepEqual(data.reads, ['/zarr.json', '/humidity/zarr.json']);
});

test('v2 consolidated discovery delegates metadata normalization to Zarrita', async () => {
  const metadata = {
    '.zgroup': { zarr_format: 2 },
    '.zattrs': {},
    'temperature/.zarray': {
      zarr_format: 2,
      shape: [1, 1, 1],
      chunks: [1, 1, 1],
      dtype: '<f4',
      compressor: null,
      filters: null,
      fill_value: 0,
      order: 'C',
    },
    'temperature/.zattrs': { units: 'K' },
  };
  const reads = [];
  const raw = {
    async get(path) {
      reads.push(path);
      return path === '/.zmetadata' ? encode({ zarr_consolidated_format: 1, metadata }) : undefined;
    },
  };
  const store = await openZarrStore(raw);
  const fields = await discoverZarrFields(store);
  assert.equal(fields[0].dtype, 'float32');
  assert.equal(fields[0].attrs.units, 'K');
  assert.deepEqual(reads, ['/zarr.json', '/.zmetadata']);

  const consolidated = await withConsolidatedMetadata(raw, { format: 'v2' });
  reads.length = 0;
  assert.equal(
    (await discoverZarrFields(await openZarrStore(consolidated)))[0].path,
    '/temperature',
  );
  assert.deepEqual(reads, ['/zarr.json']);
});

test('field discovery accepts unknown codecs without loading or decoding them', async () => {
  const metadata = array();
  metadata.codecs.push({ name: 'not-registered', configuration: {} });
  const fields = await discoverZarrFields(await openZarrStore(fixture({ cloud: metadata }).source));
  assert.equal(fields[0].path, '/cloud');
});

test('v2 root arrays can be selected without consolidated metadata or listing', async () => {
  const metadata = {
    zarr_format: 2,
    shape: [1, 1, 1],
    chunks: [1, 1, 1],
    dtype: '<i2',
    compressor: null,
    filters: null,
    fill_value: 0,
    order: 'C',
  };
  const files = new Map([
    ['/.zarray', encode(metadata)],
    ['/.zattrs', encode({ units: 'm' })],
  ]);
  const field = await openZarrField(await openZarrStore(files));
  assert.equal(field.path, '/');
  assert.equal(field.dtype, 'int16');
  assert.equal(field.attrs.units, 'm');
});

test('opening a field keeps array extensions and does not retain its opening signal', async () => {
  const files = new Map([
    ['/zarr.json', encode(array())],
    ['/c/0/0/0', new Uint8Array(new Float32Array([3]).buffer)],
  ]);
  const scale = defineArrayExtension((field) => ({
    async getChunk(coords, options) {
      const chunk = await field.getChunk(coords, options);
      return { ...chunk, data: Float32Array.from(chunk.data, (value) => value * 2) };
    },
  }));
  const extended = defineStoreExtension(() => ({ arrayExtensions: [scale] }))({
    get: async (path) => files.get(path),
  });
  const opening = new AbortController();
  const field = await openZarrField(await openZarrStore(extended), { signal: opening.signal });
  opening.abort();
  assert.deepEqual([...(await field.getChunk([0, 0, 0])).data], [6]);
});

test('malformed consolidated metadata and multiscale declarations reject instead of changing discovery strategy', async () => {
  for (const [path, bytes] of [
    ['/zarr.json', encode({ ...group(), consolidated_metadata: { metadata: [] } })],
    [
      '/zarr.json',
      encode({ ...group(), consolidated_metadata: { kind: 'external', metadata: {} } }),
    ],
    ['/zarr.json', encode([])],
    ['/.zmetadata', encode({ zarr_consolidated_format: 1, metadata: [] })],
    ['/zarr.json', new TextEncoder().encode('{invalid')],
  ]) {
    const store = await openZarrStore(new Map([[path, bytes]]));
    await assert.rejects(discoverZarrFields(store), /metadata|JSON|property/i);
  }
  for (const multiscales of [{ layout: [] }, { layout: [{ asset: 3 }] }]) {
    const data = fixture({ cloud: group({ multiscales }) });
    await assert.rejects(
      discoverZarrFields(await openZarrStore(data.source)),
      /Invalid multiscale layout at \/cloud/,
    );
  }
});

test('null consolidated metadata from an older writer is treated as absent', async () => {
  const data = fixture({ temperature: array() }, { consolidated: false });
  data.files.set('/zarr.json', encode({ ...group(), consolidated_metadata: null }));
  const field = await openZarrField(await openZarrStore(data.source), { field: 'temperature' });
  assert.equal(field.path, '/temperature');
});

test('discovery cancellation stops metadata reads and preserves the cancellation reason', async () => {
  const controller = new AbortController();
  const reason = new Error('Discovery cancelled');
  const data = fixture(
    { temperature: array() },
    {
      consolidated: false,
      listPaths: () => ['/temperature'],
    },
  );
  const store = await openZarrStore({
    listPaths: data.source.listPaths,
    async get(path, options) {
      const bytes = await data.source.get(path, options);
      if (path === '/temperature/zarr.json') {
        controller.abort(reason);
      }
      return bytes;
    },
  });
  await assert.rejects(
    discoverZarrFields(store, { signal: controller.signal }),
    (error) => error === reason,
  );
  assert.deepEqual(data.reads, ['/zarr.json', '/temperature/zarr.json']);
});

test('cancellation reaches a pending v2 consolidated metadata request', async () => {
  const controller = new AbortController();
  let start;
  const started = new Promise((resolve) => {
    start = resolve;
  });
  const store = await openZarrStore({
    async get(path, options) {
      if (path !== '/.zmetadata') {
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
  const discovery = discoverZarrFields(store, { signal: controller.signal });
  const reason = new Error('V2 metadata cancelled');
  const rejected = assert.rejects(discovery, (error) => error === reason);
  await started;
  controller.abort(reason);
  await rejected;
});

test('volume readers use shared discovery when field is omitted', async () => {
  const data = fixture({ temperature: array() });
  data.source.get = async (path) =>
    path === '/temperature/c/0/0/0'
      ? new Uint8Array(new Float32Array([8]).buffer)
      : data.files.get(path);
  const reader = await openZarrVolumeReader(data.source, {
    layout: { axes: ['z', 'y', 'x'], origin: [0, 0, 0], spacing: [1, 1, 1] },
  });
  try {
    assert.deepEqual([...(await reader.readFrame(0)).values], [8]);
  } finally {
    reader.dispose();
  }
});

test('volume field opening supports omitted attributes without reading scalar values', async () => {
  const metadata = array();
  delete metadata.attributes;
  const data = fixture({ temperature: metadata });
  const reader = await openZarrVolumeReader(data.source, {
    field: 'temperature',
    layout: { axes: ['z', 'y', 'x'], origin: [0, 0, 0], spacing: [1, 1, 1] },
  });
  try {
    assert.deepEqual(reader.geometry.dimensions, [1, 1, 1]);
    assert.deepEqual(data.reads, ['/zarr.json']);
  } finally {
    reader.dispose();
  }
});

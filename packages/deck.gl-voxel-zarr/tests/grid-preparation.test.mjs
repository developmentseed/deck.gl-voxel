import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IcechunkStore } from 'icechunk-js';
import {
  openZarrField,
  openZarrStore,
  prepareFieldGrid,
  readFieldMetadata,
  SourceChunkCache,
} from '../dist/index.js';

const encode = (value) => new TextEncoder().encode(JSON.stringify(value));
const region = { start: [0, 0, 0], end: [2, 1, 3] };
const placement = { origin: [10, 20, -30], spacing: [2, -3, 10], crs: 'EPSG:4326' };

function fixture() {
  const files = new Map([
    ['/zarr.json', encode({ zarr_format: 3, node_type: 'group', attributes: {} })],
  ]);
  const reads = [];
  const store = {
    async get(path, options) {
      options?.signal?.throwIfAborted();
      reads.push(path);

      return files.get(path);
    },
  };

  const add = (path, names, shape, chunks, values, attrs = {}, dtype = 'float32') => {
    files.set(
      `/${path}/zarr.json`,
      encode({
        zarr_format: 3,
        node_type: 'array',
        shape,
        dimension_names: names,
        data_type: dtype,
        chunk_grid: { name: 'regular', configuration: { chunk_shape: chunks } },
        chunk_key_encoding: { name: 'default', configuration: { separator: '/' } },
        fill_value: 0,
        codecs: [{ name: 'bytes', configuration: { endian: 'little' } }],
        attributes: attrs,
      }),
    );

    const constructors = { float32: Float32Array, float64: Float64Array, int16: Int16Array };
    const chunkCounts = shape.map((size, axis) => Math.ceil(size / chunks[axis]));
    const positions = Array(shape.length).fill(0);
    const count = chunks.reduce((total, size) => total * size, 1);

    const write = (axis) => {
      if (axis < shape.length) {
        for (let i = 0; i < chunkCounts[axis]; i++) {
          positions[axis] = i;
          write(axis + 1);
        }

        return;
      }

      const data = new constructors[dtype](count);

      for (let flat = 0; flat < count; flat++) {
        let remaining = flat;
        const cell = positions.map((position, dimension) => position * chunks[dimension]);

        for (let dimension = shape.length - 1; dimension >= 0; dimension--) {
          cell[dimension] += remaining % chunks[dimension];
          remaining = Math.floor(remaining / chunks[dimension]);
        }

        data[flat] = cell.some((value, dimension) => value >= shape[dimension]) ? 0 : values(cell);
      }

      files.set(`/${path}/c/${positions.join('/')}`, new Uint8Array(data.buffer));
    };

    write(0);
  };

  const field = async (path = 'values', options = {}) =>
    readFieldMetadata(await openZarrField(store, { field: path }), options);

  return { add, store, files, reads, field };
}

function cache() {
  return new SourceChunkCache({ maxBytes: 4096, maxRequests: 2 });
}

test('forecast steps can use explicit display Z without interpreting seconds as height', async () => {
  const data = fixture();

  data.add(
    'temperature',
    ['init_time', 'lead_time', 'latitude', 'longitude'],
    [2, 3, 1, 2],
    [1, 3, 1, 2],
    ([run, lead, , x]) => run * 100 + lead * 10 + x,
  );
  data.add('lead_time', ['lead_time'], [3], [3], ([step]) => step * 21600, {
    standard_name: 'forecast_period',
    units: 'seconds',
  });

  const field = await data.field('temperature', { axes: [null, 'z', 'y', 'x'] });
  const chunks = cache();

  try {
    const grid = await prepareFieldGrid(field, {
      cache: chunks,
      placement: { origin: [-1, 1, -500], spacing: [1, -1, 1000], crs: 'EPSG:4326' },
      selection: { 0: 1 },
      region: { start: [0, 0, 0], end: [2, 1, 3] },
    });

    assert.deepEqual(grid.dimensions, [2, 1, 3]);
    assert.deepEqual([...grid.values], [100, 101, 110, 111, 120, 121]);
    assert.deepEqual([...grid.vertical.centers], [0, 1000, 2000]);
    assert.ok(!data.reads.some((path) => path.startsWith('/lead_time/c/')));
  } finally {
    chunks.dispose();
  }
});

test('plain Zarr prepares only a bounded region with explicit placement and fixed dimensions', async () => {
  const data = fixture();

  data.add(
    'values',
    ['x', 'time', 'z', 'y', 'member'],
    [6, 2, 3, 3, 2],
    [2, 2, 2, 2, 1],
    ([x, t, z, y, member]) => x + y * 10 + z * 100 + t * 1000 + member * 10000,
  );

  const field = await data.field('values', { axes: ['x', 'time', 'z', 'y', null] });
  const chunks = cache();

  try {
    const result = await prepareFieldGrid(field, {
      cache: chunks,
      placement,
      selection: { 1: 1, 4: 1 },
      region: { start: [2, 1, 0], end: [4, 3, 3] },
    });

    assert.deepEqual(result.dimensions, [2, 2, 3]);
    assert.deepEqual(
      [...result.values],
      [11012, 11013, 11022, 11023, 11112, 11113, 11122, 11123, 11212, 11213, 11222, 11223],
    );

    assert.ok(result.readiness.every((value) => value === 1));
    assert.deepEqual(result.horizontal.affine, [2, 0, 15, 0, -3, 15.5]);
    assert.deepEqual([...result.vertical.centers], [-25, -15, -5]);

    const sourceReads = data.reads.filter((path) => path.includes('/c/'));

    assert.ok(sourceReads.every((path) => path.startsWith('/values/c/1/0/')));
    await prepareFieldGrid(field, {
      cache: chunks,
      placement,
      selection: { 1: 1, 4: 1 },
      region: { start: [2, 1, 0], end: [4, 3, 3] },
    });

    assert.equal(data.reads.filter((path) => path.includes('/c/')).length, sourceReads.length);
  } finally {
    chunks.dispose();
  }
});

test('packing and missing rules run before float32 conversion and zero fill remains valid', async () => {
  const data = fixture();

  data.add(
    'values',
    ['z', 'y', 'x'],
    [1, 1, 6],
    [1, 1, 6],
    ([, , x]) => [0, -9, -8, 2, 5, 6][x],
    { scale_factor: 2, add_offset: 10, _FillValue: -9, missing_value: -8, valid_range: [0, 5] },
    'int16',
  );

  const field = await data.field('values', { axes: ['z', 'y', 'x'] });
  const chunks = cache();

  try {
    const result = await prepareFieldGrid(field, {
      cache: chunks,
      placement,
      region: { start: [0, 0, 0], end: [6, 1, 1] },
    });

    assert.deepEqual([...result.values], [10, NaN, NaN, 14, 20, NaN]);
    assert.deepEqual([...result.readiness], [1, 2, 2, 1, 1, 2]);
  } finally {
    chunks.dispose();
  }
});

test('Zarr v2 column-major storage keeps the same XYZ output order', async () => {
  const data = fixture();

  data.files.delete('/zarr.json');
  data.files.set('/.zgroup', encode({ zarr_format: 2 }));
  data.files.set('/.zattrs', encode({}));
  data.files.set(
    '/values/.zarray',
    encode({
      zarr_format: 2,
      shape: [2, 2, 2],
      chunks: [2, 2, 2],
      dtype: '<i2',
      order: 'F',
      compressor: null,
      filters: null,
      fill_value: 0,
    }),
  );
  data.files.set(
    '/values/.zattrs',
    encode({ _ARRAY_DIMENSIONS: ['z', 'y', 'x'], scale_factor: 0.1 }),
  );
  data.files.set(
    '/values/0.0.0',
    new Uint8Array(new Int16Array([0, 100, 10, 110, 1, 101, 11, 111]).buffer),
  );

  const field = await data.field('values', { axes: ['z', 'y', 'x'] });
  const chunks = cache();

  try {
    const result = await prepareFieldGrid(field, {
      cache: chunks,
      placement,
      region: { start: [0, 0, 0], end: [2, 2, 2] },
    });

    assert.deepEqual([...result.values], [0, 0.1, 1, 1.1, 10, 10.1, 11, 11.1].map(Math.fround));
  } finally {
    chunks.dispose();
  }
});

test('packed length coordinates and regular target arithmetic agree at profile endpoints', async () => {
  const data = fixture();

  data.add('values', ['z', 'y', 'x'], [2, 1, 2], [1, 1, 2], ([z, , x]) => z * 10 + x);
  data.add(
    'height',
    ['z'],
    [2],
    [2],
    ([z]) => [0, 10][z],
    { units: 'cm', positive: 'up', scale_factor: 2, add_offset: 10 },
    'int16',
  );

  const field = await data.field('values', {
    axes: ['z', 'y', 'x'],
    verticalCoordinates: 'height',
  });
  const chunks = cache();

  try {
    const result = await prepareFieldGrid(field, {
      cache: chunks,
      placement,
      region: { start: [0, 0, 0], end: [2, 1, 2] },
      vertical: { origin: 0, spacing: 0.2, count: 2 },
    });

    assert.deepEqual([...result.values], [0, 1, 10, 11]);
  } finally {
    chunks.dispose();
  }
});

for (const sourceDescending of [false, true]) {
  for (const targetDescending of [false, true]) {
    test(`vertical interpolation handles source descending=${sourceDescending} and target descending=${targetDescending}`, async () => {
      const data = fixture();
      const heights = sourceDescending ? [20, 7, 0] : [0, 7, 20];

      data.add('values', ['z', 'y', 'x'], [3, 1, 2], [1, 1, 2], ([z, , x]) => heights[z] * 2 + x);
      data.add('height', ['z'], [3], [3], ([z]) => heights[z], { units: 'm', positive: 'up' });

      const field = await data.field('values', {
        axes: ['z', 'y', 'x'],
        verticalCoordinates: 'height',
      });
      const chunks = cache();

      try {
        const result = await prepareFieldGrid(field, {
          cache: chunks,
          placement,
          region,
          vertical: {
            origin: targetDescending ? 22.5 : -2.5,
            spacing: targetDescending ? -5 : 5,
            count: 5,
          },
        });
        const expected = targetDescending ? [20, 15, 10, 5, 0] : [0, 5, 10, 15, 20];

        assert.deepEqual(
          [...result.values],
          expected.flatMap((height) => [height * 2, height * 2 + 1]),
        );

        assert.ok(result.readiness.every((status) => status === 1));
      } finally {
        chunks.dispose();
      }
    });
  }
}

test('GeoZarr uses parsed placement and preserves irregular descending depths without collection requirements', async () => {
  const data = fixture();

  data.add('values', ['depth', 'y', 'x'], [3, 1, 2], [1, 1, 2], ([z, , x]) => z * 10 + x, {
    'proj:code': 'EPSG:4326',
    'spatial:dimensions': ['y', 'x'],
    'spatial:shape': [1, 2],
    'spatial:transform': [1, 0.25, 50, 0.1, -1, 10],
    'spatial:registration': 'node',
  });

  data.add('depth', ['depth'], [3], [3], ([z]) => [1, 2, 5][z], {
    standard_name: 'depth',
    units: 'km',
  });

  const field = await data.field();
  const chunks = cache();

  try {
    const result = await prepareFieldGrid(field, { cache: chunks, region });

    assert.deepEqual([...result.vertical.centers], [-1000, -2000, -5000]);
    assert.deepEqual(result.horizontal.affine, [1, 0.25, 50, 0.1, -1, 10]);
    assert.equal(result.horizontal.crs.code, 'EPSG:4326');
    assert.equal(result.verticalSampling, 'native');
    assert.equal('geometry' in result, false);
  } finally {
    chunks.dispose();
  }
});

for (const nodeRegistration of [false, true]) {
  test(`affine selection preserves shear and ${nodeRegistration ? 'node' : 'pixel'} registration`, async () => {
    const data = fixture();

    data.add('values', ['z', 'y', 'x'], [2, 4, 6], [1, 2, 2], ([z, y, x]) => z * 100 + y * 10 + x, {
      'proj:code': 'EPSG:3857',
      'spatial:dimensions': ['y', 'x'],
      'spatial:shape': [4, 6],
      'spatial:transform': [2, 0.5, 100, 0.25, -3, 50],
      ...(nodeRegistration && { 'spatial:registration': 'node' }),
    });
    data.add('z', ['z'], [2], [2], ([z]) => z * 10, { axis: 'Z', units: 'm' });

    const field = await data.field();
    const chunks = cache();

    try {
      const grid = await prepareFieldGrid(field, {
        cache: chunks,
        region: { start: [1, 1, 0], end: [6, 4, 2], step: [2, 2, 1] },
      });

      assert.deepEqual(grid.dimensions, [3, 2, 2]);
      assert.deepEqual(
        grid.horizontal.affine,
        nodeRegistration ? [4, 1, 102.5, 0.5, -6, 47.25] : [4, 1, 103.75, 0.5, -6, 45.875],
      );
      assert.deepEqual([...grid.values], [11, 13, 15, 31, 33, 35, 111, 113, 115, 131, 133, 135]);
    } finally {
      chunks.dispose();
    }
  });
}

test('striding and adjacent regions keep their physical centers fixed', async () => {
  const data = fixture();

  data.add('values', ['z', 'y', 'x'], [1, 1, 6], [1, 1, 2], ([, , x]) => x);

  const field = await data.field('values', { axes: ['z', 'y', 'x'] });
  const chunks = cache();

  try {
    const left = await prepareFieldGrid(field, {
      cache: chunks,
      placement,
      region: { start: [0, 0, 0], end: [4, 1, 1], step: [2, 1, 1] },
    });
    const right = await prepareFieldGrid(field, {
      cache: chunks,
      placement,
      region: { start: [2, 0, 0], end: [6, 1, 1], step: [2, 1, 1] },
    });

    assert.deepEqual([...left.values], [0, 2]);
    assert.deepEqual([...right.values], [2, 4]);
    assert.equal(left.horizontal.affine[2] + left.horizontal.affine[0], right.horizontal.affine[2]);
  } finally {
    chunks.dispose();
  }
});

test('plain placement retains regular cell geometry for a single selected Z sample', async () => {
  const data = fixture();

  data.add('values', ['z', 'y', 'x'], [3, 1, 2], [1, 1, 2], ([z, , x]) => z * 10 + x);

  const field = await data.field('values', { axes: ['z', 'y', 'x'] });
  const chunks = cache();

  try {
    const result = await prepareFieldGrid(field, {
      cache: chunks,
      placement,
      region: { start: [0, 0, 1], end: [2, 1, 2] },
    });

    assert.deepEqual([...result.vertical.centers], [-15]);
    assert.deepEqual(result.vertical.regular, { origin: -20, spacing: 10, count: 1 });

    const sampled = await prepareFieldGrid(field, {
      cache: chunks,
      placement,
      region,
      vertical: { origin: -25, spacing: 10, count: 2 },
    });

    assert.equal(sampled.verticalSampling, 'linear');
    assert.deepEqual([...sampled.values], [5, 6, 15, 16]);
    assert.deepEqual(sampled.vertical.regular, { origin: -25, spacing: 10, count: 2 });
  } finally {
    chunks.dispose();
  }
});

test('collapsed target and plain placement axes fail before scalar reads', async () => {
  const data = fixture();

  data.add('values', ['z', 'y', 'x'], [3, 1, 2], [1, 1, 2], () => 1);

  const field = await data.field('values', { axes: ['z', 'y', 'x'] });
  const chunks = cache();

  try {
    await assert.rejects(
      prepareFieldGrid(field, {
        cache: chunks,
        placement,
        region,
        vertical: { origin: 1e20, spacing: 1, count: 2 },
      }),
      /distinct|precision/,
    );
    await assert.rejects(
      prepareFieldGrid(field, {
        cache: chunks,
        region,
        placement: { origin: [0, 0, 1e20], spacing: [1, 1, 1] },
      }),
      /distinct|precision/,
    );

    assert.ok(data.reads.every((path) => !path.includes('/c/')));
  } finally {
    chunks.dispose();
  }
});

test('non-finite GeoZarr determinants cannot pass placement validation', async () => {
  const data = fixture();

  data.add('values', ['z', 'y', 'x'], [3, 1, 2], [1, 1, 2], () => 1, {
    'proj:code': 'EPSG:4326',
    'spatial:dimensions': ['y', 'x'],
    'spatial:shape': [1, 2],
    'spatial:transform': [1e308, 1e308, 0, 1e308, 1e308, 0],
  });

  data.add('height', ['z'], [3], [3], ([z]) => z, { units: 'm', positive: 'up' });

  const field = await data.field('values', { verticalCoordinates: 'height' });
  const chunks = cache();

  try {
    await assert.rejects(prepareFieldGrid(field, { cache: chunks, region }), /invertible/);

    assert.ok(data.reads.every((path) => !path.includes('/c/')));
  } finally {
    chunks.dispose();
  }
});

test('vertical boundary attributes and named dimensions must agree with their coordinate', async () => {
  for (const [names, attrs] of [
    [['z', 'vertex'], { positive: 'up' }],
    [['other', 'vertex'], {}],
    [['z', 'vertex'], { standard_name: 'height' }],
  ]) {
    const data = fixture();

    data.add('values', ['z', 'y', 'x'], [2, 1, 2], [1, 1, 2], () => 1);
    data.add('height', ['z'], [2], [2], ([z]) => z * 2 + 1, {
      units: 'm',
      positive: 'down',
      standard_name: 'depth',
      bounds: 'bounds',
    });

    data.add('bounds', names, [2, 2], [2, 2], ([z, vertex]) => z * 2 + vertex * 2, attrs);

    const field = await data.field('values', {
      axes: ['z', 'y', 'x'],
      verticalCoordinates: 'height',
    });
    const chunks = cache();

    try {
      await assert.rejects(
        prepareFieldGrid(field, {
          cache: chunks,
          placement,
          region: { start: [0, 0, 0], end: [2, 1, 2] },
        }),
        /bounds|boundary/i,
      );

      assert.ok(data.reads.every((path) => !path.startsWith('/values/c/')));
    } finally {
      chunks.dispose();
    }
  }
});

test('a direction override applies to both centers and matching stored boundary metadata', async () => {
  const data = fixture();

  data.add('values', ['z', 'y', 'x'], [2, 1, 1], [1, 1, 1], ([z]) => z * 10 + 10);
  data.add('height', ['z'], [2], [2], ([z]) => z * 2 + 1, {
    units: 'm',
    positive: 'down',
    bounds: 'bounds',
  });

  data.add('bounds', ['z', 'vertex'], [2, 2], [2, 2], ([z, vertex]) => z * 2 + vertex * 2, {
    units: 'm',
    positive: 'down',
  });

  const field = await data.field('values', {
    axes: ['z', 'y', 'x'],
    verticalCoordinates: 'height',
    verticalPositive: 'up',
  });
  const chunks = cache();

  try {
    const result = await prepareFieldGrid(field, {
      cache: chunks,
      placement,
      region: { start: [0, 0, 0], end: [1, 1, 2] },
      vertical: { origin: 0, spacing: 1, count: 4 },
    });

    assert.deepEqual([...result.values], [10, 10, 20, 20]);
  } finally {
    chunks.dispose();
  }
});

test('regular vertical sampling preserves unread and missing states in progress snapshots', async (context) => {
  let tick = 0;

  context.mock.method(performance, 'now', () => (tick += 100));

  const data = fixture();

  data.add(
    'values',
    ['z', 'y', 'x'],
    [3, 1, 2],
    [1, 1, 2],
    ([z, , x]) => (x === 1 && z === 1 ? -9 : z * 10),
    { _FillValue: -9 },
  );

  data.add('height', ['z'], [3], [3], ([z]) => z * 10, { units: 'm', axis: 'Z' });

  const field = await data.field('values', {
    axes: ['z', 'y', 'x'],
    verticalCoordinates: 'height',
  });
  const chunks = cache();
  const snapshots = [];

  try {
    const result = await prepareFieldGrid(field, {
      cache: chunks,
      placement,
      region,
      vertical: { origin: -2.5, spacing: 5, count: 5 },
      onProgress: (grid) => snapshots.push(grid),
    });

    assert.deepEqual([...result.values], [0, 0, 5, NaN, 10, NaN, 15, NaN, 20, 20]);
    assert.equal(snapshots[0].readiness[2], 0);
    assert.equal(snapshots[1].readiness[3], 2);
    assert.equal(
      snapshots[1].readiness[7],
      2,
      'known missing dominates an unread interpolation neighbor',
    );

    assert.deepEqual([...snapshots[0].values], [0, 0, NaN, NaN, NaN, NaN, NaN, NaN, NaN, NaN]);
    assert.deepEqual(snapshots.at(-1).values, result.values);
    assert.deepEqual(snapshots.at(-1).readiness, result.readiness);
    assert.notEqual(snapshots.at(-1).values, result.values);
    assert.deepEqual([...result.vertical.centers], [0, 5, 10, 15, 20]);
  } finally {
    chunks.dispose();
  }
});

test('per-column physical heights use fixed time selections and retain coordinate gaps', async () => {
  const data = fixture();

  data.add(
    'values',
    ['time', 'level', 'y', 'x'],
    [2, 3, 1, 2],
    [2, 1, 1, 2],
    ([t, z, , x]) => t * 100 + z * 10 + x,
  );

  data.add(
    'height',
    ['time', 'level', 'y', 'x'],
    [2, 3, 1, 2],
    [2, 3, 1, 2],
    ([t, z, , x]) => (x === 1 && z === 1 ? -999 : z * 10 + t * 5 + x * 2),
    { standard_name: 'height', units: 'm', _FillValue: -999 },
  );

  const field = await data.field('values', {
    axes: ['time', 'z', 'y', 'x'],
    verticalDimension: 'level',
    verticalCoordinates: 'height',
  });
  const chunks = cache();

  try {
    const result = await prepareFieldGrid(field, {
      cache: chunks,
      placement,
      region,
      selection: { 0: 1 },
      vertical: { origin: 2.5, spacing: 5, count: 5 },
    });

    assert.deepEqual([...result.values], [100, NaN, 105, NaN, 110, NaN, 115, NaN, 120, NaN]);

    const native = await prepareFieldGrid(field, {
      cache: chunks,
      placement,
      region,
      selection: { 0: 1 },
    });

    assert.equal(native.vertical.layout, 'columns');
    assert.deepEqual([...native.vertical.centers], [5, 7, 15, NaN, 25, 27]);
    assert.equal(native.readiness[3], 2);
  } finally {
    chunks.dispose();
  }
});

test('native interval boundaries are preserved and regular sampling leaves declared gaps missing', async () => {
  const data = fixture();

  data.add('values', ['depth', 'y', 'x'], [2, 1, 1], [1, 1, 1], ([z]) => [10, 20][z]);
  data.add('depth', ['depth'], [2], [2], ([z]) => [1, 4][z], {
    units: 'm',
    standard_name: 'depth',
    bounds: 'bounds',
  });

  data.add(
    'bounds',
    ['depth', 'vertex'],
    [2, 2],
    [2, 2],
    ([z, v]) =>
      [
        [0, 2],
        [3, 5],
      ][z][v],
  );

  const field = await data.field('values', { axes: ['z', 'y', 'x'], verticalCoordinates: 'depth' });
  const chunks = cache();
  const request = { cache: chunks, placement, region: { start: [0, 0, 0], end: [1, 1, 2] } };

  try {
    const native = await prepareFieldGrid(field, request);

    assert.deepEqual([...native.vertical.bounds], [-0, -2, -3, -5]);

    const result = await prepareFieldGrid(field, {
      ...request,
      vertical: { origin: -5, spacing: 1, count: 5 },
    });

    assert.deepEqual([...result.values], [20, 20, NaN, 10, 10]);
    assert.equal(result.verticalSampling, 'interval');

    const edges = await prepareFieldGrid(field, {
      ...request,
      vertical: { origin: -5.5, spacing: 1, count: 6 },
    });

    assert.deepEqual(
      [...edges.values],
      [20, 20, NaN, 10, 10, NaN],
      'intervals use lower-inclusive and upper-exclusive physical bounds',
    );
  } finally {
    chunks.dispose();
  }
});

test('allocation caps and invalid selections fail before any source chunks are read', async () => {
  const data = fixture();

  data.add('values', ['time', 'z', 'y', 'x'], [2, 3, 1, 2], [1, 1, 1, 2], () => 1);

  const field = await data.field('values', { axes: ['time', 'z', 'y', 'x'] });
  const chunks = cache();
  const request = { cache: chunks, placement, region, selection: { 0: 0 } };

  try {
    for (const invalid of [
      { maxCells: 5 },
      { maxCells: 5, vertical: { origin: 0, spacing: 1, count: 1 } },
      { maxBytes: 1 },
      { selection: {} },
      { selection: { 0: 2 } },
      { selection: { 0: 0, 1: 0 } },
      { region: { start: [0, 0, 0], end: [3, 1, 3] } },
      { vertical: { origin: 0, spacing: 0, count: 3 } },
      { priority: Infinity },
      { placement: { origin: [0, 0, 0], spacing: [1, 1, 0] } },
    ]) {
      await assert.rejects(prepareFieldGrid(field, { ...request, ...invalid }));
    }

    assert.ok(data.reads.every((path) => !path.includes('/c/')));
  } finally {
    chunks.dispose();
  }
});

test('plain fields require placement and unsupported vertical coordinates are not treated as indices', async () => {
  const data = fixture();

  data.add('values', ['z', 'y', 'x'], [3, 1, 2], [1, 1, 2], () => 1);
  data.add('height', ['z'], [3], [3], ([z]) => [1, 1, 2][z], { units: 'm', axis: 'Z' });

  const field = await data.field('values', {
    axes: ['z', 'y', 'x'],
    verticalCoordinates: 'height',
  });
  const chunks = cache();

  try {
    await assert.rejects(prepareFieldGrid(field, { cache: chunks, region }), /explicit placement/);
    await assert.rejects(
      prepareFieldGrid(field, { cache: chunks, region, placement }),
      /strictly monotonic/,
    );

    assert.ok(data.reads.every((path) => !path.startsWith('/values/c/')));
  } finally {
    chunks.dispose();
  }
});

test('cancelling one preparation preserves another preparation sharing native reads', async () => {
  const data = fixture();

  data.add('values', ['z', 'y', 'x'], [1, 1, 2], [1, 1, 2], ([, , x]) => x + 1);

  const field = await data.field('values', { axes: ['z', 'y', 'x'] });
  const chunks = cache();
  const controller = new AbortController();
  const request = { cache: chunks, region: { start: [0, 0, 0], end: [2, 1, 1] }, placement };
  const originalGet = data.store.get;
  let finish, transportSignal;

  data.store.get = async (path, options) => {
    if (path.includes('/c/')) {
      transportSignal = options.signal;
      await new Promise((resolve) => {
        finish = resolve;
      });
    }

    return originalGet(path, options);
  };

  try {
    const first = assert.rejects(
      prepareFieldGrid(field, { ...request, signal: controller.signal }),
      /left preparation/,
    );
    const kept = prepareFieldGrid(field, request);

    for (let attempt = 0; attempt < 100 && !finish; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }

    assert.ok(finish);
    controller.abort(new Error('left preparation'));
    await first;
    assert.equal(transportSignal.aborted, false);
    finish();

    assert.deepEqual([...(await kept).values], [1, 2]);

    const again = await prepareFieldGrid(field, request);

    assert.deepEqual([...again.values], [1, 2]);
    assert.equal(data.reads.filter((path) => path.includes('/c/')).length, 1);
  } finally {
    chunks.dispose();
  }
});

for (const geo of [false, true]) {
  test(`${geo ? 'GeoZarr' : 'plain Zarr'} preparation uses the same path through Icechunk storage`, async (context) => {
    const data = fixture();
    const attrs = geo
      ? {
          'proj:code': 'EPSG:3857',
          'spatial:dimensions': ['y', 'x'],
          'spatial:shape': [1, 2],
          'spatial:transform': [2, 0, 10, 0, -3, 20],
        }
      : {};

    data.add('values', ['z', 'y', 'x'], [3, 1, 2], [1, 1, 2], ([z, , x]) => z * 2 + x, attrs);
    data.add('height', ['z'], [3], [3], ([z]) => z * 10, { units: 'm', positive: 'up' });
    context.mock.method(IcechunkStore, 'open', async () => ({
      ...data.store,
      listNodes: () => [],
    }));

    const store = await openZarrStore('https://fixture.test/data.icechunk');
    const node = await openZarrField(store, { field: 'values' });

    const field = await readFieldMetadata(node, {
      ...(geo ? {} : { axes: ['z', 'y', 'x'] }),
      verticalCoordinates: 'height',
    });
    const chunks = cache();

    try {
      const result = await prepareFieldGrid(field, {
        cache: chunks,
        region,
        ...(geo ? {} : { placement }),
      });

      assert.deepEqual([...result.values], [0, 1, 2, 3, 4, 5]);
      assert.deepEqual([...result.vertical.centers], [0, 10, 20]);
    } finally {
      chunks.dispose();
    }
  });
}

test('plain placement preserves unequal vertical intervals before regular sampling', async () => {
  const data = fixture();

  data.add('values', ['z', 'y', 'x'], [3, 1, 1], [3, 1, 1], ([z]) => z + 1);

  const field = await data.field('values', { axes: ['z', 'y', 'x'] });
  const chunks = cache();
  const placement = {
    origin: [0, 0, 0],
    spacing: [1, 1, -1],
  };
  const options = {
    cache: chunks,
    placement,
    verticalBounds: [
      [0, -0.05],
      [-0.05, -0.15],
      [-0.15, -0.3],
    ],
    region: { start: [0, 0, 0], end: [1, 1, 3] },
  };

  try {
    const native = await prepareFieldGrid(field, options);

    assert.deepEqual([...native.vertical.bounds], [0, -0.05, -0.05, -0.15, -0.15, -0.3]);
    assert.deepEqual([...native.values], [1, 2, 3]);

    const sampled = await prepareFieldGrid(field, {
      ...options,
      vertical: { origin: 0, spacing: -0.05, count: 6 },
    });

    assert.deepEqual([...sampled.values], [1, 2, 2, 3, 3, 3]);
    assert.equal(sampled.verticalSampling, 'interval');

    for (const verticalBounds of [
      [[0, -1]],
      [
        [0, -1],
        [-0.5, -2],
        [-2, -3],
      ],
      [
        [0, NaN],
        [-1, -2],
        [-2, -3],
      ],
    ]) {
      await assert.rejects(
        prepareFieldGrid(field, {
          ...options,
          verticalBounds,
        }),
        /one pair|not overlap|finite/,
      );
    }
  } finally {
    chunks.dispose();
  }
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WebMercatorViewport } from '@deck.gl/core';
import { worldToLngLat } from '@math.gl/web-mercator';
import { cellValue } from 'deck.gl-voxel';
import { IcechunkStore } from 'icechunk-js';
import { selectOverviewLevelIndex } from '../dist/cells/selection.js';
import { discoverMultiscaleFields, openZarrCellReader } from '../dist/index.js';

globalThis.requestAnimationFrame ??= (fn) => setTimeout(() => fn(performance.now()), 0);
globalThis.cancelAnimationFrame ??= clearTimeout;

test('local screen error selects useful stored levels with hysteresis around transitions', () => {
  assert.equal(selectOverviewLevelIndex(5, 6), 0);
  assert.equal(selectOverviewLevelIndex(0.2, 6), 3);
  assert.equal(selectOverviewLevelIndex(0.01, 6), 5);
  assert.equal(selectOverviewLevelIndex(0.95, 6, 1), 1);
  assert.equal(selectOverviewLevelIndex(1.49, 6, 1), 1);
  assert.equal(selectOverviewLevelIndex(1.6, 6, 1), 0);
});

function fixture(groundValues = {}, consolidated = true, prefix = '', names = ['alpha', 'beta']) {
  const nodes = {},
    bytes = new Map();
  const array = (path, shape, type, data, attributes = {}) => {
    nodes[path] = {
      zarr_format: 3,
      node_type: 'array',
      shape,
      data_type: type,
      dimension_names:
        shape.length === 3 ? ['z', 'y', 'x'] : shape.length === 2 ? ['y', 'x'] : ['z'],
      chunk_grid: { name: 'regular', configuration: { chunk_shape: shape } },
      chunk_key_encoding: { name: 'default', configuration: { separator: '/' } },
      fill_value: type === 'uint8' ? 0 : 'NaN',
      codecs: [{ name: 'bytes', configuration: { endian: 'little' } }],
      attributes,
    };
    bytes.set(`/${path}/c/${shape.map(() => 0).join('/')}`, new Uint8Array(data.buffer));
  };
  for (const name of names) {
    const path = prefix ? `${prefix}/${name}` : name;
    const attrs = {
      'proj:code': 'EPSG:3857',
      'spatial:dimensions': ['y', 'x'],
      'spatial:registration': 'pixel',
      'spatial:shape': [4, 4],
      'spatial:transform': [250, 0, -500, 0, -250, 500],
      multiscales: {
        layout: [
          {
            asset: '0',
            'spatial:shape': [4, 4],
            'spatial:transform': [250, 0, -500, 0, -250, 500],
          },
          {
            asset: '1',
            'spatial:shape': [2, 2],
            'spatial:transform': [500, 0, -500, 0, -500, 500],
            derived_from: '0',
            resampling_method: 'average',
          },
        ],
      },
    };
    nodes[path] = { zarr_format: 3, node_type: 'group', attributes: attrs };
    const validity = new Uint8Array(32).fill(1);
    if (name === 'alpha') {
      validity[0] = 0;
    }
    array(
      `${path}/0`,
      [2, 4, 4],
      'float32',
      new Float32Array(32).fill(name === 'alpha' ? 0.2 : 0.8),
    );
    array(
      `${path}/1`,
      [2, 2, 2],
      'float32',
      new Float32Array(8).fill(name === 'alpha' ? 0.4 : 0.6),
    );
    array(`${path}/validity`, [2, 4, 4], 'uint8', validity);
    const ground = groundValues[name] ?? new Float32Array(16).fill(10);
    const finiteGround = ground.filter(Number.isFinite);
    array(`${path}/ground`, [4, 4], 'float32', ground, {
      actual_range: [Math.min(...finiteGround), Math.max(...finiteGround)],
    });
    array(`${path}/z`, [2], 'float32', new Float32Array([2.5, 7.5]), {
      units: 'm',
      positive: 'up',
    });
  }
  const doc = {
    zarr_format: 3,
    node_type: 'group',
    attributes: {},
    ...(consolidated
      ? { consolidated_metadata: { kind: 'inline', must_understand: false, metadata: nodes } }
      : {}),
  };
  for (const [path, node] of Object.entries(nodes)) {
    bytes.set(`/${path}/zarr.json`, new TextEncoder().encode(JSON.stringify(node)));
  }
  bytes.set('/zarr.json', new TextEncoder().encode(JSON.stringify(doc)));
  let reads = 0,
    active = 0,
    maxActive = 0;
  return {
    fields: names.map((name) => ({
      path: prefix ? `${prefix}/${name}` : name,
      verticalCoordinates: 'z',
      groundElevation: 'ground',
      validity: 'validity',
    })),
    counts: () => ({ reads, maxActive }),
    store: {
      async get(path, options) {
        options?.signal?.throwIfAborted();
        return bytes.get(path);
      },
    },
    fetch: async (request) => {
      const path = new URL(request.url).pathname;
      const value = bytes.get(path);
      if (path.includes('/c/')) {
        reads++;
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active--;
        request.signal.throwIfAborted();
      }
      return new Response(value ?? null, { status: value ? 200 : 404 });
    },
  };
}
async function settled(source) {
  for (let i = 0; i < 500; i++) {
    const s = source.getStats();
    if (!s.activeTileLoads && !s.pendingTileCount) {
      return;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Not settled: ${JSON.stringify(source.getStats())}`);
}

function trackInstanceReads(mesh) {
  const instances = mesh.instances;
  let reads = 0;
  Object.defineProperty(mesh, 'instances', {
    configurable: true,
    get: () => {
      reads++;
      return instances;
    },
  });
  return () => reads;
}

test('cell readers and existing metadata access open Icechunk before reading field metadata', async (context) => {
  const fixtureData = fixture();
  const opens = [];
  context.mock.method(IcechunkStore, 'open', async (_storage, options) => {
    opens.push(options);
    return {
      ...fixtureData.store,
      listNodes: () => fixtureData.fields.map((field) => ({ path: `/${field.path}` })),
    };
  });
  const fetch = () => assert.fail('The reader bypassed Icechunk storage');
  const source = await openZarrCellReader('https://fixture.test/repo.icechunk', {
    fields: fixtureData.fields,
    binCount: 10,
    valueRange: [0, 1],
    fetch,
  });
  try {
    assert.deepEqual(
      source.fields.map((field) => field.path),
      ['alpha', 'beta'],
    );
    source.updateView(
      new WebMercatorViewport({
        width: 600,
        height: 500,
        longitude: 0,
        latitude: 0,
        zoom: 15,
      }),
      20,
    );
    await settled(source);
    assert.deepEqual(source.getStats().errors, []);
    assert.ok(source.getTiles().some((tile) => tile.mesh.count > 0));
  } finally {
    source.dispose();
  }

  const fields = await discoverMultiscaleFields('https://fixture.test/repository', {
    storage: { type: 'icechunk', tag: 'published' },
    fetch,
  });
  assert.deepEqual(
    fields.map((field) => field.path),
    ['alpha', 'beta'],
  );
  assert.equal(opens.length, 2);
  assert.equal(opens[1].tag, 'published');
});

test(
  'field opening limits concurrency and preserves sorted order after out-of-order reads',
  { timeout: 2000 },
  async () => {
    const names = Array.from(
      { length: 32 },
      (_, index) => `field-${String(31 - index).padStart(2, '0')}`,
    );
    const fixtureData = fixture({}, true, '', names);
    const pending = new Map();
    let active = 0;
    let peak = 0;
    const opening = openZarrCellReader(
      {
        async get(path, options) {
          if (path.endsWith('/z/c/0')) {
            active++;
            peak = Math.max(peak, active);
            await new Promise((resolve) => pending.set(path, resolve));
            active--;
          }
          return fixtureData.store.get(path, options);
        },
      },
      { fields: fixtureData.fields, binCount: 10, valueRange: [0, 1] },
    );
    await waitFor(() => pending.size === 27);
    assert.equal(active, 27);
    for (const release of [...pending.values()].reverse()) {
      release();
    }
    await waitFor(() => pending.size === names.length);
    for (const release of pending.values()) {
      release();
    }
    const source = await opening;
    try {
      assert.equal(peak, 27);
      assert.deepEqual(
        source.fields.map((field) => field.path),
        [...names].sort(),
      );
      assert.ok(source.fields.every((field) => field.dimensions[2] === 2));
    } finally {
      source.dispose();
    }
  },
);

test(
  'failed or cancelled field opening aborts outstanding reads without starting queued fields',
  { timeout: 2000 },
  async (context) => {
    for (const mode of ['failure', 'cancellation']) {
      await context.test(mode, async () => {
        const names = Array.from({ length: 32 }, (_, index) => `field-${index}`);
        const fixtureData = fixture({}, true, '', names);
        const controller = new AbortController();
        const signals = [];
        let fail;
        const reason = new Error(mode);
        const opening = openZarrCellReader(
          {
            async get(path, options) {
              if (path.endsWith('/z/c/0')) {
                signals.push(options.signal);
                await new Promise((_, reject) => {
                  fail ??= () => reject(reason);
                  options.signal.addEventListener('abort', () => reject(options.signal.reason), {
                    once: true,
                  });
                });
              }
              return fixtureData.store.get(path, options);
            },
          },
          {
            fields: fixtureData.fields,
            binCount: 10,
            valueRange: [0, 1],
            signal: controller.signal,
          },
        );
        const rejected = assert.rejects(opening, (error) => error === reason);
        await waitFor(() => signals.length === 27);
        if (mode === 'failure') {
          fail();
        } else {
          controller.abort(reason);
        }
        await rejected;
        assert.equal(signals.length, 27);
        assert.ok(signals.every((signal) => signal.aborted));
      });
    }
  },
);

async function waitFor(predicate) {
  const deadline = performance.now() + 1000;
  while (!predicate()) {
    if (performance.now() >= deadline) {
      throw new Error('Timed out waiting for field reads.');
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

test('field discovery uses custom fetch and reads metadata without coordinate or payload chunks', async () => {
  const fixtureData = fixture();
  const paths = [];
  const fields = await discoverMultiscaleFields('https://fixture.test/', {
    fetch: (request) => {
      paths.push(new URL(request.url).pathname);
      return fixtureData.fetch(request);
    },
  });
  assert.deepEqual(
    fields.map((field) => field.path),
    ['alpha', 'beta'],
  );
  assert.ok(fields.every((field) => field.attributes['proj:code'] === 'EPSG:3857'));
  assert.deepEqual(paths, ['/zarr.json']);
  assert.equal(fixtureData.counts().reads, 0);
});

test('field discovery propagates caller cancellation to the custom fetch', async () => {
  const controller = new AbortController();
  let notifyStarted = () => {};
  const started = new Promise((resolve) => {
    notifyStarted = resolve;
  });
  let receivedSignal;
  const discovering = discoverMultiscaleFields('https://fixture.test/', {
    signal: controller.signal,
    fetch: (request) => {
      receivedSignal = request.signal;
      notifyStarted();
      return new Promise((_, reject) => {
        request.signal.addEventListener('abort', () => reject(request.signal.reason), {
          once: true,
        });
      });
    },
  });
  await started;
  const reason = new Error('Metadata loading cancelled.');
  controller.abort(reason);
  await assert.rejects(discovering, { message: reason.message });
  assert.equal(receivedSignal.aborted, true);
  assert.equal(receivedSignal.reason, reason);
});

test('native overlap ownership and gaps are deterministic; return visits reuse retained tiles', async () => {
  const fixtureData = fixture();
  const source = await openZarrCellReader('https://fixture.test/', {
    fields: fixtureData.fields,
    binCount: 10,
    valueRange: [0, 1],
    fetch: fixtureData.fetch,
    maxRequests: 2,
    maxMeshBytes: 1000,
  });
  try {
    const viewport = new WebMercatorViewport({
      width: 600,
      height: 500,
      longitude: 0,
      latitude: 0,
      zoom: 15,
      pitch: 30,
    });
    source.updateView(viewport, 20);
    await settled(source);
    const tiles = source.getTiles();
    assert.equal(tiles.length, 2);
    const alpha = tiles.find((t) => t.field.path === 'alpha'),
      beta = tiles.find((t) => t.field.path === 'beta');
    assert.ok(alpha && beta);
    assert.ok(Number.isNaN(cellValue(alpha.mesh.grid, 0, 0, 0)));
    assert.equal(cellValue(beta.mesh.grid, 0, 0, 0), Math.fround(0.8));
    assert.ok(Number.isNaN(cellValue(beta.mesh.grid, 1, 0, 0)));
    const geometryBefore = source.getTiles()[0].mesh;
    source.updateView(viewport, 10);
    await settled(source);
    const { getCellMeshBounds } = await import('deck.gl-voxel');
    assert.deepEqual(source.getTiles()[0].bounds, getCellMeshBounds(source.getTiles()[0].mesh, 10));
    assert.equal(source.getTiles()[0].mesh, geometryBefore);
    source.updateView(viewport, 20);
    await settled(source);
    const before = fixtureData.counts().reads;
    const preparedMeshCount = source.getStats().preparedMeshCount;
    source.updateView(
      new WebMercatorViewport({ width: 600, height: 500, longitude: 100, latitude: 20, zoom: 12 }),
      20,
    );
    assert.equal(source.getTiles().length, 0);
    source.updateView(viewport, 20);
    await settled(source);
    assert.equal(fixtureData.counts().reads, before);
    assert.equal(
      source.getStats().preparedMeshCount,
      preparedMeshCount,
      'reuse the cached desired level even if its initial overview was evicted',
    );
    assert.ok(source.getStats().meshCacheHits >= 2);
    assert.ok(fixtureData.counts().maxActive <= 2);
    const debug = source.getDebugState();
    assert.ok(debug);
    assert.equal(debug.chunks.length, 2);
    assert.ok(debug.chunks.every((c) => c.id.includes('L0')));
  } finally {
    source.dispose();
  }
});

test('ground samplers capture loaded grids without reads and preserve physical zero and NaN lookup', async () => {
  const alpha = new Float32Array(16).fill(Number.NaN);
  alpha[0] = 0;
  alpha[1] = 11;
  alpha[4] = 22;
  const beta = new Float32Array(16).fill(30);
  beta[3] = Number.NaN;
  const fixtureData = fixture({ alpha, beta });
  const source = await openZarrCellReader('https://fixture.test/', {
    fields: fixtureData.fields,
    binCount: 10,
    valueRange: [0, 1],
    fetch: fixtureData.fetch,
  });
  const viewport = new WebMercatorViewport({
    width: 600,
    height: 500,
    longitude: 0,
    latitude: 0,
    zoom: 15,
    farZMultiplier: 4,
  });
  try {
    const beforeLoading = source.createGroundSampler();
    const startupReads = fixtureData.counts().reads;
    assert.equal(beforeLoading(0, 0), undefined);
    assert.equal(fixtureData.counts().reads, startupReads);
    source.updateView(viewport, 20);
    await settled(source);
    assert.deepEqual(
      source.getTiles().map((tile) => tile.field.path),
      ['alpha', 'beta'],
    );
    const grid = source.getTiles()[0].mesh.grid;
    assert.ok(grid.spacing[1] < 0);
    const sample = source.createGroundSampler();
    const position = (x, y) =>
      worldToLngLat([
        grid.origin[0] + (x + 0.5) * grid.spacing[0],
        grid.origin[1] + (y + 0.5) * grid.spacing[1],
      ]);
    const reads = fixtureData.counts().reads;
    assert.equal(sample(...position(0, 0)), 0);
    assert.equal(sample(...position(1, 0)), 11);
    assert.equal(sample(...position(0, 1)), 22);
    assert.equal(sample(...position(2, 0)), 30);
    assert.equal(sample(...position(3, 0)), undefined);
    assert.equal(sample(180, 0), undefined);
    assert.equal(beforeLoading(...position(0, 0)), undefined);
    assert.equal(fixtureData.counts().reads, reads);
    source.updateView(viewport, 20, new Set(['beta']));
    await settled(source);
    const changedReads = fixtureData.counts().reads;
    assert.equal(source.createGroundSampler()(...position(0, 0)), 30);
    assert.equal(sample(...position(0, 0)), 0);
    assert.equal(sample(...position(1, 0)), 11);
    assert.equal(fixtureData.counts().reads, changedReads);
  } finally {
    source.dispose();
  }
});

test('pausing cancels active reads and keeps view changes dormant until resume', async () => {
  const fixtureData = fixture();
  let hold = false;
  const blocked = [];
  const source = await openZarrCellReader('https://fixture.test/', {
    fields: fixtureData.fields,
    binCount: 10,
    valueRange: [0, 1],
    fetch: async (request) => {
      request.signal.throwIfAborted();
      if (hold && new URL(request.url).pathname.includes('/c/')) {
        blocked.push(request.signal);
        await new Promise((_, reject) => {
          request.signal.addEventListener('abort', () => reject(request.signal.reason), {
            once: true,
          });
        });
      }
      return fixtureData.fetch(request);
    },
  });
  const viewport = new WebMercatorViewport({
    width: 600,
    height: 500,
    longitude: 0,
    latitude: 0,
    zoom: 15,
  });
  try {
    hold = true;
    source.updateView(viewport, 20);
    for (let i = 0; i < 100 && blocked.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(blocked.length > 0, 'start real reads before pausing');
    source.setPaused(true);
    assert.ok(blocked.every((signal) => signal.aborted));
    assert.equal(source.getStats().activeTileLoads, 0);
    assert.equal(source.getStats().pendingTileCount, 0);
    const started = blocked.length;
    source.updateView(viewport, 20, new Set(['beta']));
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(blocked.length, started, 'no replacement reads or retries while paused');
    assert.deepEqual(source.getStats().errors, []);
    hold = false;
    source.setPaused(false);
    source.setPaused(true);
    source.setPaused(false);
    await settled(source);
    assert.ok(source.getTiles().length > 0);
    assert.ok(source.getTiles().every((tile) => tile.field.path === 'beta'));
    assert.deepEqual(source.getStats().errors, []);
    const tiles = source.getTiles();
    const reads = fixtureData.counts().reads;
    source.setPaused(true);
    assert.ok(
      source.getDebugState().chunks.every((chunk) => chunk.status === 'ready'),
      'paused cached tiles retain their logical chunk metadata',
    );
    source.setPaused(false);
    await settled(source);
    assert.deepEqual(source.getTiles(), tiles, 'resuming retains prepared meshes');
    assert.equal(fixtureData.counts().reads, reads, 'cached tiles do not download again');
  } finally {
    source.dispose();
  }
});

test('failed array metadata is retried without reopening the cell reader', async () => {
  const data = fixture({}, false);
  let attempts = 0;
  const source = await openZarrCellReader(
    {
      async get(path, options) {
        if (path === '/alpha/1/zarr.json' && ++attempts === 1) {
          throw new Error('Temporary array metadata failure');
        }
        return data.store.get(path, options);
      },
    },
    {
      fields: [data.fields[0]],
      binCount: 10,
      valueRange: [0, 1],
    },
  );
  try {
    source.updateView(
      new WebMercatorViewport({
        width: 600,
        height: 500,
        longitude: 0,
        latitude: 0,
        zoom: 6,
      }),
      20,
    );
    for (let attempt = 0; attempt < 300 && attempts < 2; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(attempts, 2, 'the failed metadata promise must not be reused');
    await settled(source);
    assert.ok(source.getTiles().length > 0);
    assert.deepEqual(source.getStats().errors, []);
  } finally {
    source.dispose();
  }
});

test('resuming reuses opened metadata after displayed tiles are removed', async () => {
  const data = fixture({}, false);
  const metadataReads = [];
  const source = await openZarrCellReader(
    {
      async get(path, options) {
        if (path.endsWith('/zarr.json')) {
          metadataReads.push(path);
        }
        return data.store.get(path, options);
      },
    },
    {
      fields: [data.fields[0]],
      binCount: 10,
      valueRange: [0, 1],
    },
  );
  const viewport = new WebMercatorViewport({
    width: 600,
    height: 500,
    longitude: 0,
    latitude: 0,
    zoom: 6,
  });
  try {
    source.updateView(viewport, 20);
    await settled(source);
    const openedReads = metadataReads.slice();
    source.setPaused(true);
    source.updateView(viewport, 20, new Set());
    source.updateView(viewport, 20, new Set(['alpha']));
    source.setPaused(false);
    await settled(source);
    assert.ok(source.getTiles().length > 0);
    assert.deepEqual(metadataReads, openedReads);
  } finally {
    source.dispose();
  }
});

test('resuming replaces unfinished metadata reads from the cancelled batch', async () => {
  const data = fixture({}, false);
  let metadataSignal;
  let attempts = 0;
  const source = await openZarrCellReader('https://fixture.test/', {
    fields: [data.fields[0]],
    binCount: 10,
    valueRange: [0, 1],
    fetch: async (request) => {
      if (new URL(request.url).pathname === '/alpha/1/zarr.json' && ++attempts === 1) {
        metadataSignal = request.signal;
        await new Promise((_, reject) => {
          request.signal.addEventListener('abort', () => reject(request.signal.reason), {
            once: true,
          });
        });
      }
      return data.fetch(request);
    },
  });
  try {
    source.updateView(
      new WebMercatorViewport({
        width: 600,
        height: 500,
        longitude: 0,
        latitude: 0,
        zoom: 6,
      }),
      20,
    );
    for (let attempt = 0; attempt < 100 && !metadataSignal; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(metadataSignal);
    source.setPaused(true);
    source.setPaused(false);
    assert.equal(metadataSignal.aborted, true);
    for (let attempt = 0; attempt < 100 && attempts < 2; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(attempts, 2, 'resume must not wait for a retry of the cancelled metadata promise');
    await settled(source);
    assert.ok(source.getTiles().length > 0);
    assert.deepEqual(source.getStats().errors, []);
  } finally {
    source.dispose();
  }
});

test('temporary failures retain the loaded overview and recover without camera movement', async () => {
  const fixtureData = fixture();
  let remaining = 3;
  const source = await openZarrCellReader('https://fixture.test/', {
    fields: [fixtureData.fields[0]],
    binCount: 10,
    valueRange: [0, 1],
    fetch: async (request) => {
      if (request.url.includes('/alpha/0/c/') && remaining-- > 0) {
        return new Response(null, { status: 503 });
      }
      return fixtureData.fetch(request);
    },
  });
  try {
    source.updateView(
      new WebMercatorViewport({
        width: 600,
        height: 500,
        longitude: 0,
        latitude: 0,
        zoom: 15,
        pitch: 30,
      }),
      20,
    );
    for (let i = 0; i < 300 && !source.getStats().errors.length; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(source.getStats().errors.length, 1);
    assert.equal(
      source.getTiles()[0].levelIndex,
      1,
      'the useful overview survives failed refinement',
    );
    await settled(source);
    assert.equal(source.getTiles()[0].levelIndex, 0);
    assert.deepEqual(source.getStats().errors, []);
  } finally {
    source.dispose();
  }
});

test('adjacent levels have overlapping hysteresis rather than a shared toggle threshold', () => {
  const finer = selectOverviewLevelIndex(1.51, 6, 1);
  assert.equal(finer, 0);
  assert.equal(selectOverviewLevelIndex(1.48, 6, finer), 0);
  const coarser = selectOverviewLevelIndex(0.99, 6, 0);
  assert.equal(coarser, 1);
  assert.equal(selectOverviewLevelIndex(1.02, 6, coarser), 1);
});

test('resolution uses both horizontal cell edges when rotating a pitched view by 90 degrees', async () => {
  const fixtureData = fixture();
  const source = await openZarrCellReader('https://fixture.test/', {
    fields: [fixtureData.fields[0]],
    binCount: 10,
    valueRange: [0, 1],
    fetch: fixtureData.fetch,
  });
  try {
    const view = { width: 600, height: 500, longitude: 0, latitude: 0, zoom: 9, pitch: 80 };
    source.updateView(new WebMercatorViewport({ ...view, bearing: 0 }), 20);
    await settled(source);
    const levelIndex = source.getTiles()[0].levelIndex;
    assert.equal(levelIndex, 0);
    source.updateView(new WebMercatorViewport({ ...view, bearing: 90 }), 20);
    await settled(source);
    assert.equal(
      source.getTiles()[0].levelIndex,
      levelIndex,
      'A bearing change must not coarsen cells whose other horizontal edge remains clearly visible',
    );
  } finally {
    source.dispose();
  }
});

test('inspector reuses mesh bounds across polls and camera changes, invalidating physical changes', async () => {
  const fixtureData = fixture();
  const source = await openZarrCellReader('https://fixture.test/', {
    fields: [fixtureData.fields[0]],
    binCount: 10,
    valueRange: [0, 1],
    fetch: fixtureData.fetch,
  });
  try {
    const view = { width: 600, height: 500, longitude: 0, latitude: 0, zoom: 15 };
    source.updateView(new WebMercatorViewport(view), 20);
    await settled(source);
    const { mesh } = source.getTiles()[0];
    const instanceReads = trackInstanceReads(mesh);
    const initial = source.getDebugState();
    assert.ok(initial);
    const firstReads = instanceReads();
    assert.deepEqual(source.getDebugState(), initial);
    assert.equal(instanceReads(), firstReads, 'polling must not scan unchanged mesh runs');

    source.updateView(new WebMercatorViewport({ ...view, bearing: 5 }), 20);
    await settled(source);
    const panned = source.getDebugState();
    assert.notDeepEqual(panned.volumeToClip, initial.volumeToClip);
    assert.deepEqual(panned.geometry, initial.geometry);
    assert.equal(
      instanceReads(),
      firstReads,
      'moving the camera must reuse mesh contribution bounds',
    );

    const { grid } = mesh;
    const x1 = grid.origin[0] + grid.spacing[0] * grid.dimensions[0];
    const y1 = grid.origin[1] + grid.spacing[1] * grid.dimensions[1];
    const clip = [
      Math.min(grid.origin[0], x1),
      Math.min(grid.origin[1], y1),
      2,
      Math.max(grid.origin[0], x1),
      Math.max(grid.origin[1], y1),
      3,
    ];
    const clipped = source.getDebugState(clip);
    assert.notDeepEqual(clipped.geometry, panned.geometry);
    const clippedReads = instanceReads();
    assert.deepEqual(source.getDebugState([...clip]), clipped);
    assert.equal(
      instanceReads(),
      clippedReads,
      'equivalent clip values must reuse contribution bounds',
    );
    clip[2] = 2.5;
    assert.notDeepEqual(source.getDebugState(clip).geometry, clipped.geometry);
    const changedClipReads = instanceReads();
    assert.deepEqual(source.getDebugState(), panned, 'removing clipping restores uncut bounds');
    assert.equal(instanceReads(), changedClipReads, 'clipping must preserve cached uncut bounds');

    source.updateView(new WebMercatorViewport({ ...view, bearing: 5 }), 10);
    await settled(source);
    const stretched = source.getDebugState();
    assert.notDeepEqual(stretched.geometry, panned.geometry);
    const stretchedReads = instanceReads();
    assert.deepEqual(source.getDebugState(), stretched);
    assert.equal(instanceReads(), stretchedReads);
  } finally {
    source.dispose();
  }
});

test('inspector reports clipped displayed envelopes without changing cached source tiles', async () => {
  const fixtureData = fixture();
  const source = await openZarrCellReader('https://fixture.test/', {
    fields: fixtureData.fields,
    binCount: 10,
    valueRange: [0, 1],
    fetch: fixtureData.fetch,
  });
  try {
    source.updateView(
      new WebMercatorViewport({ width: 600, height: 500, longitude: 0, latitude: 0, zoom: 15 }),
      20,
    );
    await settled(source);
    const tiles = source.getTiles();
    const grid = tiles[0].mesh.grid;
    const x0 = Math.min(grid.origin[0], grid.origin[0] + grid.spacing[0] * grid.dimensions[0]);
    const y0 = Math.min(grid.origin[1], grid.origin[1] + grid.spacing[1] * grid.dimensions[1]);
    const width = Math.abs(grid.spacing[0] * grid.dimensions[0]);
    const height = Math.abs(grid.spacing[1] * grid.dimensions[1]);
    const bounds = [
      x0 + width / 4,
      y0 + height / 4,
      2,
      x0 + (width * 3) / 4,
      y0 + (height * 3) / 4,
      3,
    ];
    const reads = fixtureData.counts().reads;
    const before = source.getDebugState();
    const state = source.getDebugState(bounds);
    assert.ok(before && state);
    assert.equal(state.geometry.origin[0], bounds[0]);
    assert.equal(state.geometry.origin[1], bounds[1]);
    assert.ok(Math.abs(state.geometry.origin[0] + state.geometry.spacing[0] - bounds[3]) < 1e-12);
    assert.ok(Math.abs(state.geometry.origin[1] + state.geometry.spacing[1] - bounds[4]) < 1e-12);
    const scale = grid.elevationScales[0];
    assert.ok(Math.abs(state.geometry.origin[2] - (10 + 20 * (2 - 10)) * scale) < 1e-8);
    assert.ok(
      Math.abs(
        state.geometry.origin[2] + state.geometry.spacing[2] - (10 + 20 * (3 - 10)) * scale,
      ) < 1e-8,
    );
    assert.ok(state.chunks.every((chunk) => chunk.status === 'ready'));
    assert.ok(
      source
        .getDebugState([bounds[0], bounds[1], 1000, bounds[3], bounds[4], 1001])
        .chunks.every((chunk) => chunk.empty),
    );
    assert.deepEqual(source.getDebugState(), before);
    assert.deepEqual(source.getTiles(), tiles);
    assert.equal(fixtureData.counts().reads, reads);
  } finally {
    source.dispose();
  }
});

test('inspector clips displayed contributions while in-flight refinement keeps requested world bounds', async () => {
  const fixtureData = fixture();
  const requests = [];
  let heldFiner = 0;
  let releaseFiner = () => {};
  const finerGate = new Promise((resolve) => {
    releaseFiner = resolve;
  });
  const source = await openZarrCellReader('https://fixture.test/', {
    fields: [fixtureData.fields[0]],
    binCount: 10,
    valueRange: [0, 1],
    fetch: async (request) => {
      const path = new URL(request.url).pathname;
      requests.push(path);
      if (path.includes('/alpha/0/c/')) {
        heldFiner++;
        request.signal.throwIfAborted();
        await new Promise((resolve, reject) => {
          const abort = () => reject(request.signal.reason);
          request.signal.addEventListener('abort', abort, { once: true });
          void finerGate.then(() => {
            request.signal.removeEventListener('abort', abort);
            resolve();
          });
        });
      }
      return fixtureData.fetch(request);
    },
  });
  const worldBounds = (state, chunk) => {
    const origin = state.geometry.origin;
    const extent = state.geometry.spacing.map(
      (spacing, axis) => spacing * state.geometry.dimensions[axis],
    );
    return [
      ...chunk.min.map((fraction, axis) => origin[axis] + fraction * extent[axis]),
      ...chunk.max.map((fraction, axis) => origin[axis] + fraction * extent[axis]),
    ];
  };
  try {
    source.updateView(
      new WebMercatorViewport({ width: 600, height: 500, longitude: 0, latitude: 0, zoom: 15 }),
      20,
    );
    for (let i = 0; i < 100 && heldFiner === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(
      heldFiner,
      1,
      'hold a real finer scalar request after the overview becomes useful',
    );
    const tiles = source.getTiles();
    assert.equal(tiles.length, 1);
    assert.equal(tiles[0].levelIndex, 1);
    const instanceReads = trackInstanceReads(tiles[0].mesh);
    const grid = tiles[0].mesh.grid;
    const x0 = Math.min(grid.origin[0], grid.origin[0] + grid.spacing[0] * grid.dimensions[0]);
    const y0 = Math.min(grid.origin[1], grid.origin[1] + grid.spacing[1] * grid.dimensions[1]);
    const width = Math.abs(grid.spacing[0] * grid.dimensions[0]);
    const height = Math.abs(grid.spacing[1] * grid.dimensions[1]);
    const clip = [
      x0 + width / 4,
      y0 + height / 4,
      2,
      x0 + (width * 3) / 4,
      y0 + (height * 3) / 4,
      3,
    ];
    const stats = source.getStats();
    const beforeRequests = [...requests];
    const beforeCounts = fixtureData.counts();
    const before = source.getDebugState();
    const clipped = source.getDebugState(clip);
    assert.ok(before && clipped);
    const clippedReads = instanceReads();
    assert.deepEqual(source.getDebugState([...clip]), clipped);
    assert.equal(
      instanceReads(),
      clippedReads,
      'polling during refinement must reuse both clipped and uncut contribution bounds',
    );
    const pending = before.chunks.filter((chunk) => chunk.id.endsWith(' pending'));
    const clippedPending = clipped.chunks.filter((chunk) => chunk.id.endsWith(' pending'));
    const displayed = clipped.chunks.filter((chunk) => chunk.id.endsWith(' displayed'));
    assert.equal(pending.length, 1);
    assert.equal(clippedPending.length, 1);
    assert.equal(displayed.length, 1);
    assert.deepEqual(worldBounds(clipped, clippedPending[0]), worldBounds(before, pending[0]));
    assert.deepEqual(
      clipped.geometry,
      before.geometry,
      'the uncut requested contribution remains in the envelope',
    );
    const displayedWorld = worldBounds(clipped, displayed[0]);
    const expected = [
      clip[0],
      clip[1],
      (10 + 20 * (clip[2] - 10)) * grid.elevationScales[0],
      clip[3],
      clip[4],
      (10 + 20 * (clip[5] - 10)) * grid.elevationScales[0],
    ];
    for (let axis = 0; axis < 6; axis++) {
      assert.ok(Math.abs(displayedWorld[axis] - expected[axis]) < 1e-10);
    }
    assert.deepEqual(
      clipped.chunks.map(({ id, status }) => ({ id, status })),
      before.chunks.map(({ id, status }) => ({ id, status })),
    );
    assert.ok(
      clipped.chunks.every((chunk) =>
        [...chunk.min, ...chunk.max].every((value) => value >= 0 && value <= 1),
      ),
    );
    assert.deepEqual(source.getStats(), stats);
    assert.deepEqual(source.getTiles(), tiles);
    assert.deepEqual(requests, beforeRequests);
    assert.deepEqual(fixtureData.counts(), beforeCounts);
    assert.deepEqual(source.getDebugState(), before);
    releaseFiner();
    await settled(source);
    assert.equal(source.getTiles()[0].levelIndex, 0);
  } finally {
    releaseFiner();
    source.dispose();
  }
});

test('opened stores read explicit fields and exact selectors without a consolidated metadata', async (context) => {
  context.mock.method(globalThis, 'fetch', () => {
    throw new Error('Unexpected HTTP request');
  });
  const fixtureData = fixture({}, false);
  for (const selection of [
    { fields: [fixtureData.fields[0]] },
    { field: 'alpha', verticalCoordinates: 'z', groundElevation: 'ground', validity: 'validity' },
  ]) {
    const reader = await openZarrCellReader(fixtureData.store, {
      ...selection,
      binCount: 10,
      valueRange: [0, 1],
    });
    try {
      reader.updateView(
        new WebMercatorViewport({ width: 600, height: 500, longitude: 0, latitude: 0, zoom: 15 }),
        20,
      );
      await settled(reader);
      assert.equal(reader.getTiles().length, 1);
      assert.equal(reader.getTiles()[0].field.path, 'alpha');
      assert.equal(cellValue(reader.getTiles()[0].mesh.grid, 1, 0, 0), Math.fround(0.2));
      assert.equal(fixtureData.counts().reads, 0);
    } finally {
      reader.dispose();
    }
  }
  await assert.rejects(
    discoverMultiscaleFields(fixtureData.store),
    /discovery requires consolidated/,
  );
});

test('cell collections expand known paths without requiring consolidated metadata', async () => {
  const data = fixture({}, false, 'surveys');
  const reader = await openZarrCellReader(
    {
      ...data.store,
      listPaths: () => ['/surveys/alpha', '/surveys/alpha/0', '/surveys/beta', '/surveys/beta/0'],
    },
    {
      field: 'surveys',
      verticalCoordinates: 'z',
      groundElevation: 'ground',
      validity: 'validity',
      binCount: 10,
      valueRange: [0, 1],
    },
  );
  try {
    assert.deepEqual(
      reader.fields.map((field) => field.path),
      ['surveys/alpha', 'surveys/beta'],
    );
    reader.updateView(
      new WebMercatorViewport({ width: 600, height: 500, longitude: 0, latitude: 0, zoom: 15 }),
      20,
    );
    await settled(reader);
    assert.deepEqual(reader.getStats().errors, []);
    assert.ok(reader.getTiles().some((tile) => tile.mesh.count > 0));
  } finally {
    reader.dispose();
  }
});

test('exact cell selection opens group metadata once without listing other paths', async () => {
  const data = fixture({}, false);
  const metadataReads = [];
  const reader = await openZarrCellReader(
    {
      async get(path, options) {
        if (path.endsWith('/zarr.json')) {
          metadataReads.push(path);
        }
        return data.store.get(path, options);
      },
      listPaths: () => assert.fail('Exact cell selection must not enumerate paths'),
    },
    {
      field: 'alpha',
      verticalCoordinates: 'z',
      groundElevation: 'ground',
      validity: 'validity',
      binCount: 10,
      valueRange: [0, 1],
    },
  );
  try {
    assert.deepEqual(
      reader.fields.map((field) => field.path),
      ['alpha'],
    );
    assert.equal(metadataReads.filter((path) => path === '/zarr.json').length, 1);
    assert.equal(metadataReads.filter((path) => path === '/alpha/zarr.json').length, 1);
    assert.ok(!metadataReads.some((path) => path.startsWith('/beta/')));
  } finally {
    reader.dispose();
  }
});

test('a field prefix expands known fields while an exact selector keeps one field', async () => {
  const fixtureData = fixture({}, true, 'surveys');
  for (const [field, expected] of [
    ['surveys', ['surveys/alpha', 'surveys/beta']],
    ['surveys/alpha', ['surveys/alpha']],
  ]) {
    const reader = await openZarrCellReader(fixtureData.store, {
      field,
      verticalCoordinates: 'z',
      groundElevation: 'ground',
      validity: 'validity',
      binCount: 10,
      valueRange: [0, 1],
    });
    assert.deepEqual(
      reader.fields.map((item) => item.path),
      expected,
    );
    reader.dispose();
  }
});

test('cell readers keep their existing sorted field priority when metadata listing order differs', async () => {
  const data = fixture({}, true, '', ['beta', 'alpha']);
  const reader = await openZarrCellReader(data.store, {
    field: '.',
    verticalCoordinates: 'z',
    groundElevation: 'ground',
    validity: 'validity',
    binCount: 10,
    valueRange: [0, 1],
  });
  try {
    assert.deepEqual(
      reader.fields.map((field) => field.path),
      ['alpha', 'beta'],
    );
  } finally {
    reader.dispose();
  }
});

test('nonconsolidated collection fields read start-index shards without an HTTP backend', async (context) => {
  context.mock.method(globalThis, 'fetch', () => {
    throw new Error('Unexpected HTTP request');
  });
  const fixtureData = fixture({}, false);
  const path = '/alpha/0';
  const metadata = JSON.parse(
    new TextDecoder().decode(await fixtureData.store.get(`${path}/zarr.json`)),
  );
  const payload = await fixtureData.store.get(`${path}/c/0/0/0`);
  const bytes = { name: 'bytes', configuration: { endian: 'little' } };
  metadata.codecs = [
    {
      name: 'sharding_indexed',
      configuration: {
        chunk_shape: [2, 4, 4],
        codecs: [bytes],
        index_codecs: [bytes],
        index_location: 'start',
      },
    },
  ];
  const shard = new Uint8Array(16 + payload.length);
  const index = new DataView(shard.buffer);
  index.setBigUint64(0, 16n, true);
  index.setBigUint64(8, BigInt(payload.length), true);
  shard.set(payload, 16);
  const encoded = new TextEncoder().encode(JSON.stringify(metadata));
  const ranges = [];
  const store = {
    get: (key, options) =>
      key === `${path}/zarr.json` ? Promise.resolve(encoded) : fixtureData.store.get(key, options),
    getRange: async (key, range, options) => {
      options?.signal?.throwIfAborted();
      assert.equal(key, `${path}/c/0/0/0`);
      assert.ok('offset' in range);
      ranges.push(range);
      return shard.slice(range.offset, range.offset + range.length);
    },
  };
  const reader = await openZarrCellReader(store, {
    fields: [fixtureData.fields[0]],
    binCount: 10,
    valueRange: [0, 1],
  });
  try {
    reader.updateView(
      new WebMercatorViewport({ width: 600, height: 500, longitude: 0, latitude: 0, zoom: 15 }),
      20,
    );
    await settled(reader);
    const tile = reader.getTiles()[0];
    assert.equal(tile.levelIndex, 0);
    assert.equal(cellValue(tile.mesh.grid, 1, 0, 0), Math.fround(0.2));
    assert.ok(Number.isNaN(cellValue(tile.mesh.grid, 0, 0, 0)));
    assert.deepEqual(ranges, [
      { offset: 0, length: 16 },
      { offset: 16, length: payload.length },
    ]);
  } finally {
    reader.dispose();
  }
});

test('mesh budget status follows retained bytes after clearing fields and disposing', async () => {
  const fixtureData = fixture();
  const reader = await openZarrCellReader(fixtureData.store, {
    fields: fixtureData.fields,
    binCount: 10,
    valueRange: [0, 1],
    maxMeshBytes: 1,
  });
  const viewport = new WebMercatorViewport({
    width: 600,
    height: 500,
    longitude: 0,
    latitude: 0,
    zoom: 15,
  });
  try {
    reader.updateView(viewport, 20);
    await settled(reader);
    assert.ok(reader.getStats().meshBytes > 1);
    assert.equal(reader.getStats().meshBudgetExceeded, true);
    reader.updateView(viewport, 20, new Set());
    assert.equal(reader.getStats().meshBytes, 0);
    assert.equal(reader.getStats().meshBudgetExceeded, false);
    reader.updateView(viewport, 20, new Set(fixtureData.fields.map((field) => field.path)));
    await settled(reader);
    assert.ok(reader.getStats().meshBytes > 1);
    assert.equal(reader.getStats().meshBudgetExceeded, true);
    reader.dispose();
    assert.equal(reader.getStats().meshBytes, 0);
    assert.equal(reader.getStats().meshBudgetExceeded, false);
  } finally {
    reader.dispose();
  }
});

test('leaving an over-budget pinned view evicts meshes without another tile load', async () => {
  const fixtureData = fixture();
  let chunkReads = 0;
  const store = {
    get(path, options) {
      if (path.includes('/c/')) {
        chunkReads++;
      }
      return fixtureData.store.get(path, options);
    },
  };
  const reader = await openZarrCellReader(store, {
    fields: fixtureData.fields,
    binCount: 10,
    valueRange: [0, 1],
    maxMeshBytes: 1,
  });
  try {
    reader.updateView(
      new WebMercatorViewport({
        width: 600,
        height: 500,
        longitude: 0,
        latitude: 0,
        zoom: 15,
      }),
      20,
    );
    await settled(reader);
    assert.equal(reader.getTiles().length, 2, 'visible tiles stay pinned above the budget');
    assert.ok(reader.getStats().meshBytes > 1);
    assert.equal(reader.getStats().meshBudgetExceeded, true);
    const readsBeforePan = chunkReads;
    assert.ok(readsBeforePan > 0);
    reader.updateView(
      new WebMercatorViewport({
        width: 600,
        height: 500,
        longitude: 100,
        latitude: 20,
        zoom: 12,
      }),
      20,
    );
    assert.equal(reader.getTiles().length, 0);
    assert.equal(reader.getStats().meshBytes, 0);
    assert.equal(reader.getStats().meshBudgetExceeded, false);
    assert.equal(chunkReads, readsBeforePan, 'navigation evicts without a fresh load');
  } finally {
    reader.dispose();
  }
});

test('scalar refinement shares native coverage until field ownership changes', async () => {
  const fixtureData = fixture(),
    coverageReads = [];
  const store = {
    get(path, options) {
      if (/\/(validity|ground)\/c\//.test(path)) {
        coverageReads.push(path);
      }
      return fixtureData.store.get(path, options);
    },
  };
  const reader = await openZarrCellReader(store, {
    fields: fixtureData.fields,
    binCount: 10,
    valueRange: [0, 1],
    maxCacheBytes: 0,
  });
  const viewport = (zoom) =>
    new WebMercatorViewport({
      width: 600,
      height: 500,
      longitude: 0,
      latitude: 0,
      zoom,
    });
  const retainedBytes = (tiles) => {
    const buffers = new Set(
      tiles.flatMap(({ mesh }) =>
        [mesh.instances, ...Object.values(mesh.grid).filter(ArrayBuffer.isView)].map(
          (array) => array.buffer,
        ),
      ),
    );
    return [...buffers].reduce((bytes, buffer) => bytes + buffer.byteLength, 0);
  };
  try {
    reader.updateView(viewport(8), 20);
    await settled(reader);
    const coarse = reader.getTiles();
    assert.equal(coarse.length, 2);
    assert.ok(coarse.every((tile) => tile.levelIndex === 1));
    const initialReads = coverageReads.length;
    assert.ok(initialReads > 0);
    reader.updateView(viewport(15), 20);
    await settled(reader);
    const fine = reader.getTiles();
    assert.equal(fine.length, 2);
    assert.ok(fine.every((tile) => tile.levelIndex === 0));
    assert.equal(coverageReads.length, initialReads, 'refinement reads only finer scalars');
    for (const tile of fine) {
      const previous = coarse.find((entry) => entry.id === tile.id);
      assert.ok(previous);
      assert.equal(tile.mesh.grid.validity, previous.mesh.grid.validity);
      assert.equal(tile.mesh.grid.ground, previous.mesh.grid.ground);
      assert.equal(tile.mesh.grid.elevationScales, previous.mesh.grid.elevationScales);
      assert.equal(tile.mesh.grid.validityIsBitPacked, true);
    }
    const retained = [...coarse, ...fine];
    assert.equal(reader.getStats().meshBytes, retainedBytes(retained));
    assert.ok(
      reader.getStats().meshBytes < retained.reduce((bytes, tile) => bytes + tile.mesh.bytes, 0),
      'shared coverage contributes once to the cache budget',
    );
    const alpha = fine.find((tile) => tile.field.path === 'alpha'),
      beta = fine.find((tile) => tile.field.path === 'beta');
    assert.ok(alpha && beta);
    assert.ok(Number.isNaN(cellValue(alpha.mesh.grid, 0, 0, 0)));
    assert.equal(cellValue(alpha.mesh.grid, 1, 0, 0), Math.fround(0.2));
    assert.equal(cellValue(beta.mesh.grid, 0, 0, 0), Math.fround(0.8));
    assert.ok(Number.isNaN(cellValue(beta.mesh.grid, 1, 0, 0)));
    reader.updateView(viewport(8), 20, new Set(['beta']));
    await settled(reader);
    const [selected] = reader.getTiles();
    assert.ok(selected);
    assert.equal(selected.field.path, 'beta');
    assert.ok(coverageReads.length > initialReads);
    assert.notEqual(selected.mesh.grid.validity, beta.mesh.grid.validity);
    assert.equal(cellValue(selected.mesh.grid, 1, 0, 0), Math.fround(0.6));
    assert.equal(reader.getStats().meshBytes, retainedBytes([selected]));
    reader.updateView(viewport(15), 20, new Set(['beta']));
    await settled(reader);
    const [selectedFine] = reader.getTiles();
    assert.ok(selectedFine);
    assert.equal(cellValue(selectedFine.mesh.grid, 1, 0, 0), Math.fround(0.8));
    assert.equal(reader.getStats().meshBytes, retainedBytes([selected, selectedFine]));
    reader.dispose();
    assert.equal(reader.getStats().meshBytes, 0);
  } finally {
    reader.dispose();
  }
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { inspect } from 'node:util';
import { get, open, root, withRangeCoalescing } from 'zarrita';
import { openZarrStore, SourceChunkCache } from '../dist/index.js';
import { withReadCancellation } from '../dist/storage/store.js';
import { readStoreMetadata } from '../dist/zarr/metadata.js';

/** A shard contains two float32 chunks and an index at either allowed location. */
function shardFixture(indexLocation = 'start') {
  const bytes = { name: 'bytes', configuration: { endian: 'little' } };
  const metadata = new TextEncoder().encode(
    JSON.stringify({
      zarr_format: 3,
      node_type: 'array',
      shape: [4],
      data_type: 'float32',
      chunk_grid: { name: 'regular', configuration: { chunk_shape: [4] } },
      chunk_key_encoding: { name: 'default', configuration: { separator: '/' } },
      codecs: [
        {
          name: 'sharding_indexed',
          configuration: {
            chunk_shape: [2],
            codecs: [bytes],
            index_codecs: [bytes],
            index_location: indexLocation,
          },
        },
      ],
      fill_value: 0,
      attributes: {},
    }),
  );
  const shard = new Uint8Array(48);
  const indexOffset = indexLocation === 'start' ? 0 : 16;
  const payloadOffset = indexLocation === 'start' ? 32 : 0;
  const view = new DataView(shard.buffer);
  view.setBigUint64(indexOffset, BigInt(payloadOffset), true);
  view.setBigUint64(indexOffset + 8, 8n, true);
  view.setBigUint64(indexOffset + 16, BigInt(payloadOffset + 8), true);
  view.setBigUint64(indexOffset + 24, 8n, true);
  shard.set(new Uint8Array(new Float32Array([3, 9, 12, 18]).buffer), payloadOffset);
  const ranges = [];
  const read = (range) =>
    'suffixLength' in range
      ? shard.slice(-range.suffixLength)
      : shard.slice(range.offset, range.offset + range.length);
  const store = {
    get: async (path) => (path === '/zarr.json' ? metadata : undefined),
    getRange: async (path, range, options) => {
      options?.signal?.throwIfAborted();
      assert.equal(path, '/c/0');
      ranges.push(range);
      return read(range);
    },
  };
  return { store, ranges, read };
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) {
      return;
    }
    await setImmediate();
  }
  assert.fail('Expected shard read did not start.');
}

/** Defers shard indexes so cancellation can be observed before payload reads start. */
function deferredShard() {
  const fixture = shardFixture();
  const indexes = [];
  const store = {
    ...fixture.store,
    getRange(path, range, options) {
      if ('offset' in range && range.offset === 0 && range.length === 32) {
        return new Promise((resolve, reject) => {
          indexes.push({
            signal: options.signal,
            resolve: () => resolve(fixture.read(range)),
          });
          options.signal.addEventListener('abort', () => reject(options.signal.reason), {
            once: true,
          });
        });
      }
      return fixture.store.getRange(path, range, options);
    },
  };
  return { store, indexes };
}

for (const location of ['start', 'end']) {
  test(`Zarrita decodes ${location}-index shards through the readable-store boundary`, async () => {
    const fixture = shardFixture(location);
    const array = await open.v3(root(withReadCancellation(fixture.store)), { kind: 'array' });
    assert.deepEqual([...(await get(array)).data], [3, 9, 12, 18]);
    assert.deepEqual(
      fixture.ranges[0],
      location === 'start' ? { offset: 0, length: 32 } : { suffixLength: 32 },
    );
  });

  test(`source chunks reuse ${location}-index shards without reopening arrays`, async () => {
    const fixture = shardFixture(location);
    const cache = new SourceChunkCache({ maxBytes: 16 });
    const array = cache.wrapArray(await open.v3(root(fixture.store), { kind: 'array' }));
    try {
      assert.deepEqual([...(await get(array)).data], [3, 9, 12, 18]);
      const reads = fixture.ranges.length;
      assert.equal(cache.byteLength, 16);
      await get(array);
      assert.equal(fixture.ranges.length, reads);
      cache.clear();
      assert.deepEqual([...(await get(array)).data], [3, 9, 12, 18]);
      assert.equal(
        fixture.ranges.length,
        reads + 2,
        'Zarrita retains the shard index after chunk eviction',
      );
    } finally {
      cache.dispose();
    }
  });
}

test('cancelling one shard-index consumer preserves another consumer and its payload', async () => {
  const fixture = deferredShard();
  const array = await open.v3(root(withReadCancellation(fixture.store)), { kind: 'array' });
  const first = new AbortController(),
    second = new AbortController();
  const cancelled = array.getChunk([0], { signal: first.signal });
  const kept = array.getChunk([1], { signal: second.signal });
  await waitFor(() => fixture.indexes.length === 1);
  const rejection = assert.rejects(cancelled, /First consumer cancelled/);
  first.abort(new Error('First consumer cancelled'));
  await rejection;
  assert.equal(fixture.indexes[0].signal.aborted, false);
  fixture.indexes[0].resolve();
  assert.deepEqual([...(await kept).data], [12, 18]);
  assert.equal(fixture.indexes.length, 1);
});

test('cancelling every shard-index consumer aborts the shared read and permits a retry', async () => {
  const fixture = deferredShard();
  const array = await open.v3(root(withReadCancellation(fixture.store)), { kind: 'array' });
  const first = new AbortController(),
    second = new AbortController();
  const a = array.getChunk([0], { signal: first.signal });
  const b = array.getChunk([1], { signal: second.signal });
  const rejectedA = assert.rejects(a, /First consumer cancelled/);
  const rejectedB = assert.rejects(b, /Second consumer cancelled/);
  await waitFor(() => fixture.indexes.length === 1);
  first.abort(new Error('First consumer cancelled'));
  second.abort(new Error('Second consumer cancelled'));
  await Promise.all([rejectedA, rejectedB]);
  await waitFor(() => fixture.indexes[0].signal.aborted);
  const retried = array.getChunk([0]);
  await waitFor(() => fixture.indexes.length === 2);
  fixture.indexes[1].resolve();
  assert.deepEqual([...(await retried).data], [3, 9]);
});

test('coalesced byte reads keep other consumers active when one caller cancels', async () => {
  const requests = [];
  const store = withRangeCoalescing(
    withReadCancellation({
      get: async () => undefined,
      getRange: (_path, range, options) =>
        new Promise((resolve) => requests.push({ range, signal: options.signal, resolve })),
    }),
  );
  const first = new AbortController(),
    second = new AbortController();
  const a = store.getRange('/data', { offset: 0, length: 4 }, { signal: first.signal });
  const b = store.getRange('/data', { offset: 4, length: 4 }, { signal: second.signal });
  await waitFor(() => requests.length === 1);
  const rejection = assert.rejects(a, /First consumer cancelled/);
  first.abort(new Error('First consumer cancelled'));
  await rejection;
  assert.equal(requests[0].signal.aborted, false);
  assert.deepEqual(requests[0].range, { offset: 0, length: 8 });
  requests[0].resolve(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
  assert.deepEqual(await b, new Uint8Array([5, 6, 7, 8]));
});

test('HTTP retry errors keep the response status without including the source URL', async () => {
  let attempts = 0;
  const store = await openZarrStore('https://fixture.test/private-data/', {
    retry: true,
    fetch: async () => {
      attempts++;
      return new Response(null, { status: 503 });
    },
  });
  await assert.rejects(store.get('/zarr.json'), (error) => {
    assert.equal(error.message, 'Zarr request failed after three attempts.');
    assert.equal(error.cause.message, 'HTTP 503');
    assert.doesNotMatch(inspect(error), /fixture\.test|private-data/);
    return true;
  });
  assert.equal(attempts, 3);
});

test('plain opened stores keep optional range support and caller ownership', async () => {
  const source = new Map([['/value', new Uint8Array([7])]]);
  source.dispose = () => {
    throw new Error('Caller-owned store disposed');
  };
  const store = withReadCancellation(source);
  assert.equal(store.getRange, undefined);
  assert.deepEqual(await store.get('/value'), new Uint8Array([7]));
  const controller = new AbortController();
  controller.abort(new Error('Read cancelled'));
  await assert.rejects(store.get('/value', { signal: controller.signal }), /Read cancelled/);
});

test('consolidated metadata is optional while malformed metadata and transport failures reject', async () => {
  const signal = new AbortController().signal;
  assert.equal(
    (await readStoreMetadata(withReadCancellation(new Map()), signal)).format,
    undefined,
  );
  const malformed = new Map([['/zarr.json', new TextEncoder().encode('{invalid')]]);
  await assert.rejects(readStoreMetadata(withReadCancellation(malformed), signal), SyntaxError);
  const broken = {
    get: async () => {
      throw new Error('Storage unavailable');
    },
  };
  await assert.rejects(
    readStoreMetadata(withReadCancellation(broken), signal),
    /Storage unavailable/,
  );
});

test('default URL transport does not add collection retries', async () => {
  let attempts = 0;
  const store = await openZarrStore('https://fixture.test/', {
    fetch: async () => {
      attempts++;
      return new Response(null, { status: 503 });
    },
  });
  await assert.rejects(store.get('/value'), /503/);
  assert.equal(attempts, 1);
});

test('opened-store reads keep their starting batch signal across pause and resume', async () => {
  let batch = new AbortController();
  const pending = [];
  const source = {
    get: (_path, options) =>
      new Promise((resolve, reject) => {
        pending.push({ signal: options.signal, resolve });
        options.signal.addEventListener('abort', () => reject(options.signal.reason), {
          once: true,
        });
      }),
  };
  const store = withReadCancellation(source, { getBatchSignal: () => batch.signal });
  const first = store.get('/value');
  batch.abort(new Error('Batch paused'));
  batch = new AbortController();
  await assert.rejects(first, /Batch paused/);
  const next = store.get('/value');
  assert.equal(pending[0].signal.aborted, true);
  assert.equal(pending[1].signal.aborted, false);
  pending[1].resolve(new Uint8Array([8]));
  assert.deepEqual(await next, new Uint8Array([8]));
});

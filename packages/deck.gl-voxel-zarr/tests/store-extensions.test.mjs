import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IcechunkStore } from 'icechunk-js';
import {
  defineArrayExtension,
  defineStoreExtension,
  get,
  open,
  root,
  withConsolidatedMetadata,
} from 'zarrita';
import { openZarrStore } from '../dist/index.js';
import { withReadCancellation } from '../dist/storage/store.js';
import { readConsolidatedCatalog } from '../dist/zarr/catalog.js';

function fixture() {
  const array = {
    zarr_format: 3,
    node_type: 'array',
    shape: [2],
    data_type: 'float32',
    chunk_grid: { name: 'regular', configuration: { chunk_shape: [2] } },
    chunk_key_encoding: { name: 'default', configuration: { separator: '/' } },
    codecs: [{ name: 'bytes', configuration: { endian: 'little' } }],
    fill_value: 0,
    attributes: {},
  };
  const root = {
    zarr_format: 3,
    node_type: 'group',
    attributes: {},
    consolidated_metadata: {
      kind: 'inline',
      must_understand: false,
      metadata: { temperature: array },
    },
  };
  const encode = (value) => new TextEncoder().encode(JSON.stringify(value));
  const files = new Map([
    ['/zarr.json', encode(root)],
    ['/temperature/zarr.json', encode(array)],
    ['/temperature/c/0', new Uint8Array(new Float32Array([3, 9]).buffer)],
  ]);
  return { files, store: { get: async (path) => files.get(path) } };
}

test('Zarrita contents survives opening and metadata caching', async () => {
  const { store } = fixture();
  const consolidated = await withConsolidatedMetadata(store, { format: 'v3' });
  const expected = consolidated.contents();
  const opened = await openZarrStore(consolidated);

  assert.deepEqual(opened.contents(), expected);
  const cached = await readConsolidatedCatalog(opened, new AbortController().signal);
  assert.deepEqual(cached.store.contents(), expected);
  assert.deepEqual((await openZarrStore(cached.store)).contents(), expected);
});

test('array extensions still run when an array is opened through our store wrappers', async () => {
  const { store } = fixture();
  let transformedChunks = 0;
  const scaleValues = defineArrayExtension((array) => ({
    async getChunk(coordinates, options) {
      const chunk = await array.getChunk(coordinates, options);
      transformedChunks++;
      return { ...chunk, data: Float32Array.from(chunk.data, (value) => value * 2) };
    },
  }));
  const withScaling = defineStoreExtension(() => ({ arrayExtensions: [scaleValues] }));
  const extended = withScaling(store);
  const opened = await openZarrStore(extended);
  const cached = await readConsolidatedCatalog(opened, new AbortController().signal);

  assert.deepEqual(cached.store.arrayExtensions, [scaleValues]);
  const array = await open.v3(root(cached.store).resolve('/temperature'), { kind: 'array' });
  assert.deepEqual([...(await get(array)).data], [6, 18]);
  assert.equal(transformedChunks, 1);
});

test('sync stores keep private fields and prototype methods through opening', async () => {
  class Store {
    #bytes = new Uint8Array([2, 4, 6]);

    get() {
      return this.#bytes;
    }

    getRange(_path, range) {
      return this.#bytes.slice(range.offset, range.offset + range.length);
    }

    contents() {
      return [{ path: '/', kind: 'array', byteLength: this.#bytes.length }];
    }
  }
  const source = new Store();
  const opened = await openZarrStore(source);
  const wrapped = withReadCancellation(opened);

  assert.deepEqual(wrapped.contents(), source.contents());
  const fullRead = wrapped.get('/data');
  const rangeRead = wrapped.getRange('/data', { offset: 1, length: 2 });
  assert.ok(fullRead instanceof Promise);
  assert.ok(rangeRead instanceof Promise);
  assert.deepEqual(await fullRead, new Uint8Array([2, 4, 6]));
  assert.deepEqual(await rangeRead, new Uint8Array([4, 6]));
});

test('adding Icechunk path listing keeps the backend methods bound to their original store', async (context) => {
  class SnapshotStore {
    #nodes = [{ path: '/' }, { path: '/temperature' }];

    async get() {
      return undefined;
    }

    listNodes() {
      return this.#nodes;
    }
  }
  const source = new SnapshotStore();
  context.mock.method(IcechunkStore, 'open', async () => source);
  const opened = await openZarrStore('https://fixture.test/repo.icechunk');

  assert.deepEqual(opened.listPaths(), ['/', '/temperature']);
  assert.deepEqual(opened.listNodes(), source.listNodes());
});

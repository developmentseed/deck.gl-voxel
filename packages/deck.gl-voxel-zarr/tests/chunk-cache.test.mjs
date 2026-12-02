import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { ChunkCache } from '../dist/index.js';

async function until(predicate) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) {
      return;
    }
    await setImmediate();
  }
  assert.fail('Expected queued work did not run');
}

test('queued reads honor priority, promotion, concurrency and cancellation', async () => {
  const started = [],
    pending = new Map();
  const cache = new ChunkCache({
    maxBytes: 16,
    maxRequests: 1,
    load: (key) => {
      started.push(key);
      return new Promise((resolve) => pending.set(key, resolve));
    },
    byteLength: () => 4,
  });
  const signal = new AbortController().signal;
  const active = cache.read('active', signal);
  await until(() => pending.has('active'));
  const far = cache.read('far', signal, 10);
  const near = cache.read('near', signal, 0);
  const lowPriority = cache.read('low-priority', signal, 20);
  await setImmediate();
  const promoted = cache.read('low-priority', signal, 5);
  const cancelled = new AbortController();
  const rejected = assert.rejects(cache.read('cancelled', cancelled.signal, -1), /cancelled/);
  cancelled.abort(new Error('cancelled'));
  await rejected;
  pending.get('active')(1);
  await active;
  await until(() => pending.has('near'));
  assert.deepEqual(started, ['active', 'near']);
  pending.get('near')(2);
  await near;
  await until(() => pending.has('low-priority'));
  assert.deepEqual(started, ['active', 'near', 'low-priority']);
  pending.get('low-priority')(3);
  assert.deepEqual(await Promise.all([lowPriority, promoted]), [3, 3]);
  await until(() => pending.has('far'));
  pending.get('far')(4);
  await far;
  assert.deepEqual(started, ['active', 'near', 'low-priority', 'far']);
});

test('shared cancellation preserves other subscribers and cached results', async () => {
  let complete, transportSignal;
  let reads = 0;
  const cache = new ChunkCache({
    maxBytes: 4,
    load: (_, signal) => {
      reads++;
      transportSignal = signal;
      return new Promise((resolve) => {
        complete = resolve;
      });
    },
    byteLength: () => 4,
  });
  const first = new AbortController(),
    second = new AbortController();
  const rejected = assert.rejects(cache.read(0, first.signal), /first left/);
  const visible = cache.read(0, second.signal);
  await until(() => complete);
  first.abort(new Error('first left'));
  await rejected;
  assert.equal(transportSignal.aborted, false);
  complete(42);
  assert.equal(await visible, 42);
  assert.equal(await cache.read(0, second.signal), 42);
  assert.equal(reads, 1);
  cache.clear();
  assert.equal(cache.size, 0);
});

test('clearing rejects shared and queued callers before an uncooperative load finishes', async () => {
  let finish;
  const cache = new ChunkCache({
    maxBytes: 4,
    maxRequests: 1,
    load: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
    byteLength: () => 4,
  });
  const signal = new AbortController().signal;
  let rejected = 0;
  const observe = (key) =>
    assert.rejects(cache.read(key, signal), (error) => {
      assert.equal(error.name, 'AbortError');
      rejected++;
      return true;
    });
  const first = observe('active');
  const shared = observe('active');
  await until(() => finish);
  const queued = observe('queued');
  await until(() => cache.getStatus('queued') === 'queued');
  cache.clear();
  await setImmediate();
  const rejectedBeforeCompletion = rejected;
  finish(42);
  await Promise.all([first, shared, queued]);
  assert.equal(rejectedBeforeCompletion, 3);
  assert.equal(cache.size, 0);
  assert.equal(cache.byteLength, 0);
});

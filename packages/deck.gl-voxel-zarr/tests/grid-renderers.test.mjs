import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { lngLatToWorld } from '@math.gl/web-mercator';
import { getCellMeshBounds, pickCellMesh } from 'deck.gl-voxel';
import { IcechunkStore } from 'icechunk-js';
import {
  GridSampleStatus,
  openZarrGridReader,
  openZarrGridViewReader,
  prepareGridCells,
  prepareGridVolume,
  ZarrVoxelLayer,
} from '../dist/index.js';
import {
  createMercatorResampling,
  resampleVolumeFrame,
} from '../dist/renderer-inputs/mercator-resampling.js';
import { readVolume, readVolumeFrame } from './fixtures/read-volume.mjs';

const encode = (value) => new TextEncoder().encode(JSON.stringify(value));
const fullView = [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, -1, -1, -1, 1];
const layout = { axes: ['time', 'z', 'y', 'x'], origin: [10, 20, -30], spacing: [2, -3, 10] };
const palette = new Uint8Array([0, 80, 255, 255, 255, 80, 0, 255]);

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
  const array = (path, shape, names, values, attributes = {}, dtype = 'float32') => {
    files.set(
      `/${path}/zarr.json`,
      encode({
        zarr_format: 3,
        node_type: 'array',
        shape,
        dimension_names: names,
        data_type: dtype,
        chunk_grid: { name: 'regular', configuration: { chunk_shape: shape } },
        chunk_key_encoding: { name: 'default', configuration: { separator: '/' } },
        fill_value: 0,
        codecs: [{ name: 'bytes', configuration: { endian: 'little' } }],
        attributes,
      }),
    );

    const TypedArray = dtype === 'int16' ? Int16Array : Float32Array;

    files.set(
      `/${path}/c/${shape.map(() => 0).join('/')}`,
      new Uint8Array(new TypedArray(values).buffer),
    );
  };

  return { files, reads, store, array };
}

function mount(props) {
  const layer = new ZarrVoxelLayer({
    id: 'field',
    sourceOptions: { field: 'values', layout },
    ...props,
  });

  layer.getCurrentLayer = () => layer;
  layer.setState = (state) => {
    layer.state = { ...layer.state, ...state };
  };
  layer.initializeState();
  layer.updateState({ props: layer.props, oldProps: {} });

  return layer;
}

function update(layer, props) {
  const next = new ZarrVoxelLayer({ ...layer.props, ...props });

  next.state = layer.state;
  next.getCurrentLayer = () => next;
  layer.getCurrentLayer = () => next;
  next.setState = (state) => {
    next.state = { ...next.state, ...state };
  };
  next.updateState({ props: next.props, oldProps: layer.props });

  return next;
}

async function until(predicate) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) {
      return;
    }

    await setImmediate();
  }

  assert.fail('Expected shared renderer update');
}

test('plain numeric Zarr has the same decoded selection and physical placement in both render modes', async () => {
  const data = fixture();

  data.array(
    'values',
    [2, 2, 1, 2],
    ['time', 'z', 'y', 'x'],
    [0, 2, 4, -999, 10, 12, 14, -999],
    { scale_factor: 0.5, add_offset: 1, missing_value: -999 },
    'int16',
  );

  const reader = await openZarrGridReader(data.store, { field: 'values', layout });

  try {
    const grid = await reader.read(1);
    const volume = prepareGridVolume(grid);
    const meshes = await prepareGridCells(grid, 2, [0, 10]);

    assert.deepEqual([...grid.values], [6, 7, 8, NaN]);
    assert.equal(volume.values, grid.values);
    assert.deepEqual(volume.origin, [10, 20, -30]);
    assert.deepEqual(volume.spacing, [2, -3, 10]);
    assert.deepEqual(grid.selection, { 0: 1 });
    assert.deepEqual(
      [...grid.readiness],
      [
        GridSampleStatus.Valid,
        GridSampleStatus.Valid,
        GridSampleStatus.Valid,
        GridSampleStatus.Missing,
      ],
    );
    assert.deepEqual(getCellMeshBounds(meshes[0], 1), [10, 17, -30, 14, 20, -10]);
    assert.equal(
      pickCellMesh(meshes[0], { origin: [11, 19, 10], direction: [0, 0, -100] }, 1).value,
      8,
    );
    await reader.read(1);
    assert.equal(data.reads.filter((path) => path.includes('/c/')).length, 1);
  } finally {
    reader.dispose();
  }
});

test('cells retain descending physical depth intervals and their gaps', async () => {
  const data = fixture();
  const geo = {
    'proj:code': 'EPSG:3857',
    'spatial:dimensions': ['y', 'x'],
    'spatial:transform': [10, 0, 0, 0, -10, 10],
    'spatial:shape': [1, 1],
  };

  data.array('values', [3, 1, 1], ['depth', 'y', 'x'], [1, 2, 3], geo);
  data.array('depth', [3], ['depth'], [1, 4, 10], {
    units: 'm',
    positive: 'down',
    bounds: 'depth_bounds',
  });
  data.array('depth_bounds', [3, 2], ['depth', 'bounds'], [0, 2, 3, 5, 8, 12]);

  const reader = await openZarrGridReader(data.store, {
    field: 'values',
    verticalDimension: 'depth',
  });

  try {
    const grid = await reader.read(0);

    assert.throws(() => prepareGridVolume(grid), /regular physical heights/);

    const [mesh] = await prepareGridCells(grid, 1, [0, 4]);

    assert.equal(mesh.count, 3, 'equal bins must not merge across native interval gaps');
    assert.deepEqual(
      [...mesh.instances].filter((_, i) => i % 8 === 2 || i % 8 === 3),
      [-0, -2, -3, -5, -8, -12],
    );

    const bounds = getCellMeshBounds(mesh, 1);
    const scale = mesh.grid.elevationScales[0];
    const x = (bounds[0] + bounds[3]) / 2;
    const y = (bounds[1] + bounds[4]) / 2;
    const hit = pickCellMesh(
      mesh,
      { origin: [x, y, -9 * scale], direction: [0, 0, -10 * scale] },
      1,
    );

    assert.deepEqual(hit.index, [0, 0, 2]);
    assert.equal(hit.value, 3);
    assert.ok(Math.abs(hit.physicalZ + 12) < 1e-5);

    const gap = pickCellMesh(
      mesh,
      { origin: [bounds[0] - 1, y, -6 * scale], direction: [2, 0, 0] },
      1,
    );

    assert.equal(gap, undefined);
  } finally {
    reader.dispose();
  }
});

test('a declared regular height grid supports both renderers for per-column native heights', async () => {
  const data = fixture();

  data.array('values', [2, 1, 2], ['level', 'y', 'x'], [0, 100, 10, 110], {
    coordinates: 'height',
  });
  data.array('height', [2, 1, 2], ['level', 'y', 'x'], [0, 10, 10, 20], {
    standard_name: 'height',
    units: 'm',
  });

  const options = {
    field: 'values',
    layout: { axes: ['z', 'y', 'x'], origin: [0, 0, 0], spacing: [1, 1, 1] },
    vertical: { origin: 2.5, spacing: 5, count: 3 },
  };
  const reader = await openZarrGridReader(data.store, options);

  try {
    const grid = await reader.read(0);
    const volume = prepareGridVolume(grid);
    const meshes = await prepareGridCells(grid, 2, [0, 120]);

    assert.deepEqual([...volume.values], [5, NaN, 10, 100, NaN, 105]);
    assert.equal(grid.verticalSampling, 'linear');
    assert.ok(meshes[0].count > 0);
    assert.deepEqual(volume.origin, [0, 0, 2.5]);
    assert.deepEqual(volume.spacing, [1, 1, 5]);
  } finally {
    reader.dispose();
  }
});

test('render-mode and palette changes reuse the interpreted field and loaded samples', async () => {
  const data = fixture();

  data.array('values', [2, 2, 1, 2], ['time', 'z', 'y', 'x'], [0, 2, 4, 6, 10, 12, 14, 16]);

  let opened = 0;
  const errors = [];
  let layer = mount({
    source: data.store,
    frameIndex: 1,
    onSourceLoad: () => opened++,
    onError: (error) => errors.push(error),
  });

  try {
    await until(() => layer.state.completed?.grid);

    const grid = layer.state.displayed.grid;
    const reads = data.reads.length;

    layer = update(layer, { renderMode: 'cells', palette });
    await until(() => layer.state.displayed?.meshes);
    assert.equal(layer.state.displayed.grid, grid);
    assert.equal(layer.renderLayers()[0].props.renderMode, 'cells');
    layer = update(layer, { palette: new Uint8Array([255, 0, 0, 255]), valueRange: [0, 20] });
    await until(() => layer.state.displayed?.meshes[0].binCount === 1);
    layer = update(layer, { renderMode: 'volume', palette: undefined });
    await until(() => layer.renderLayers().props.volume === layer.state.displayed?.volume);
    assert.equal(layer.state.displayed.grid, grid);
    assert.equal(opened, 1);
    assert.equal(data.reads.length, reads);
    assert.deepEqual(errors, []);
  } finally {
    layer.finalizeState();
  }
});

test('cells open plain Zarr directly and frame changes keep metadata and source chunks', async () => {
  const data = fixture();

  data.array('values', [2, 2, 1, 2], ['time', 'z', 'y', 'x'], [0, 2, 4, 6, 10, 12, 14, 16]);

  const errors = [];
  let layer = mount({
    source: data.store,
    renderMode: 'cells',
    palette,
    onError: (error) => errors.push(error),
  });

  try {
    await until(() => layer.state.completed?.grid || errors.length);
    assert.deepEqual(errors, []);
    assert.deepEqual([...layer.state.displayed.grid.values], [0, 2, 4, 6]);
    layer = update(layer, { frameIndex: 1 });
    await until(() => layer.state.completed?.grid?.selection[0] === 1);
    assert.deepEqual([...layer.state.displayed.grid.values], [10, 12, 14, 16]);
    assert.equal(data.reads.filter((path) => path === '/values/zarr.json').length, 1);
    assert.equal(data.reads.filter((path) => path.includes('/c/')).length, 1);
    assert.deepEqual(errors, []);
  } finally {
    layer.finalizeState();
  }
});

test('two views share a caller-owned source without sharing disposal or displayed state', async () => {
  const data = fixture();

  data.array('values', [2, 2, 1, 2], ['time', 'z', 'y', 'x'], [0, 2, 4, 6, 10, 12, 14, 16]);

  const source = await openZarrGridReader(data.store, { field: 'values', layout });
  const first = await openZarrGridViewReader(source);
  const second = await openZarrGridViewReader(source);

  try {
    await readVolumeFrame(first, 0);
    first.dispose();
    assert.deepEqual([...(await readVolumeFrame(second, 1)).values], [10, 12, 14, 16]);
    second.dispose();
    assert.deepEqual([...(await source.read(0)).values], [0, 2, 4, 6]);
    assert.equal(data.reads.filter((path) => path.includes('/c/')).length, 1);
    await assert.rejects(readVolumeFrame(first, 0), /disposed/);
  } finally {
    first.dispose();
    second.dispose();
    source.dispose();
  }
});

test('mocked Icechunk storage uses the same preparation for volume and cells', async (context) => {
  const data = fixture();

  data.array('values', [2, 1, 2], ['z', 'y', 'x'], [0, 2, 4, 6]);
  context.mock.method(IcechunkStore, 'open', async () => ({
    ...data.store,
    async getRange(path, range, options) {
      const bytes = await data.store.get(path, options);

      return 'suffixLength' in range
        ? bytes?.slice(-range.suffixLength)
        : bytes?.slice(range.offset, range.offset + range.length);
    },
  }));

  const reader = await openZarrGridReader('https://example.invalid/data.icechunk', {
    field: 'values',
    layout: { ...layout, axes: ['z', 'y', 'x'] },
  });

  try {
    const grid = await reader.read(0);

    assert.deepEqual([...prepareGridVolume(grid).values], [0, 2, 4, 6]);

    const [mesh] = await prepareGridCells(grid, 2, [0, 10]);

    assert.ok(mesh.count > 0);
    assert.equal(data.reads.filter((path) => path.includes('/c/')).length, 1);
  } finally {
    reader.dispose();
  }
});

test('read regions leave omitted scalar data unread without changing the grid placement', async () => {
  const data = fixture();

  data.array('values', [1, 2, 1, 2], ['time', 'z', 'y', 'x'], [0, 2, 4, 6]);

  const reader = await openZarrGridViewReader(data.store, { field: 'values', layout });

  try {
    const grid = await reader.gridReader.read(0, {
      readRegions: [{ start: [0, 0, 0], end: [1, 1, 2] }],
    });

    assert.deepEqual([...grid.values], [0, NaN, 4, NaN]);
    assert.deepEqual(
      [...grid.readiness],
      [
        GridSampleStatus.Valid,
        GridSampleStatus.Unread,
        GridSampleStatus.Valid,
        GridSampleStatus.Unread,
      ],
    );

    const whole = await readVolume(reader, 0, {
      volumeToClip: fullView,
      signal: new AbortController().signal,
    });

    assert.deepEqual([...whole.values], [0, 2, 4, 6]);
    assert.deepEqual(whole.origin, [10, 20, -30]);
  } finally {
    reader.dispose();
  }
});

test('disposing one pending view leaves the shared native request alive for another view', async () => {
  const data = fixture();

  data.array('values', [2, 2, 1, 2], ['time', 'z', 'y', 'x'], [0, 2, 4, 6, 10, 12, 14, 16]);

  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const get = data.store.get;
  let chunkSignal;
  let chunkReads = 0;

  data.store.get = async (path, options) => {
    if (path.includes('/c/')) {
      chunkReads++;
      chunkSignal = options.signal;
      await pending;
    }

    return get(path, options);
  };

  const source = await openZarrGridReader(data.store, { field: 'values', layout });
  const first = await openZarrGridViewReader(source);
  const second = await openZarrGridViewReader(source);

  try {
    const cancelled = assert.rejects(readVolumeFrame(first, 0), /disposed/);
    const retained = readVolumeFrame(second, 1);

    await until(() => chunkSignal);
    first.dispose();
    await cancelled;
    assert.equal(chunkSignal.aborted, false);
    release();
    assert.deepEqual([...(await retained).values], [10, 12, 14, 16]);
    assert.equal(chunkReads, 1);
    assert.deepEqual([...(await source.read(0)).values], [0, 2, 4, 6]);
  } finally {
    release();
    first.dispose();
    second.dispose();
    source.dispose();
  }
});

test('member changes keep cells on the same source and reject spatial selections', async () => {
  const data = fixture();

  data.array('values', [2, 1, 1, 1, 2], ['member', 'time', 'z', 'y', 'x'], [1, 2, 11, 12]);

  const errors = [];
  let opened = 0;
  let layer = mount({
    source: data.store,
    renderMode: 'cells',
    palette,
    sourceOptions: {
      field: 'values',
      layout: { ...layout, axes: [null, 'time', 'z', 'y', 'x'] },
      fixedDimensionIndices: { 0: 0 },
    },
    onSourceLoad: () => opened++,
    onError: (error) => errors.push(error),
  });

  try {
    await until(() => layer.state.completed?.grid);
    layer = update(layer, { selection: { 0: 1 } });
    await until(() => layer.state.completed?.grid.selection[0] === 1);
    assert.deepEqual([...layer.state.displayed.grid.values], [11, 12]);
    assert.equal(opened, 1);
    assert.equal(data.reads.filter((path) => path.includes('/c/')).length, 1);

    const reader = layer.state.lifecycle.reader;

    await assert.rejects(reader.gridReader.read(0, { selection: { 2: 0 } }), /non-spatial/);
    assert.deepEqual(errors, []);
  } finally {
    layer.finalizeState();
  }
});

test('projected cells and volume preserve known Web Mercator positions and physical heights', async () => {
  const data = fixture();

  data.array('values', [2, 2, 2], ['z', 'y', 'x'], [1, 2, 3, 4, 5, 6, 7, 8]);

  const reader = await openZarrGridReader(data.store, {
    field: 'values',
    layout: {
      axes: ['z', 'y', 'x'],
      origin: [1113194.9079327357, 111325.1428663851, -20],
      spacing: [111319.49079327357, -111325.1428663851, 10],
      crs: 'EPSG:3857',
    },
  });

  try {
    const grid = await reader.read(0);
    const volume = prepareGridVolume(grid);
    const meshes = await prepareGridCells(grid, 2, [0, 10]);
    const bounds = getCellMeshBounds(meshes[0], 1);
    const westNorth = lngLatToWorld([10, 1]);
    const eastSouth = lngLatToWorld([12, -1]);

    for (let axis = 0; axis < 2; axis++) {
      assert.ok(Math.abs(volume.origin[axis] - westNorth[axis]) < 1e-10);
      assert.ok(Math.abs(volume.origin[axis] + 2 * volume.spacing[axis] - eastSouth[axis]) < 1e-10);
      assert.ok(Math.abs(bounds[axis] - Math.min(westNorth[axis], eastSouth[axis])) < 1e-10);
      assert.ok(Math.abs(bounds[axis + 3] - Math.max(westNorth[axis], eastSouth[axis])) < 1e-10);
    }

    assert.deepEqual([...grid.vertical.centers], [-15, -5]);
    assert.deepEqual(grid.vertical.regular, { origin: -20, spacing: 10, count: 2 });
  } finally {
    reader.dispose();
  }
});

test('native cells and regular volume keep the same geographic envelope', async () => {
  const data = fixture();

  data.array('values', [2, 2, 2], ['z', 'y', 'x'], [1, 2, 3, 4, 5, 6, 7, 8]);

  const reader = await openZarrGridReader(data.store, {
    field: 'values',
    layout: { axes: ['z', 'y', 'x'], origin: [-2, 2, 0], spacing: [2, -2, 10], crs: 'EPSG:4326' },
  });

  try {
    const grid = await reader.read(0);
    const volume = prepareGridVolume(grid);
    const meshes = await prepareGridCells(grid, 2, [0, 10]);
    const bounds = meshes.map((mesh) => getCellMeshBounds(mesh, 1));
    const low = [0, 1].map((axis) => Math.min(...bounds.map((bound) => bound[axis])));
    const high = [0, 1].map((axis) => Math.max(...bounds.map((bound) => bound[axis + 3])));

    assert.deepEqual(low, volume.origin.slice(0, 2));

    for (let axis = 0; axis < 2; axis++) {
      assert.ok(
        Math.abs(
          high[axis] - volume.origin[axis] - volume.dimensions[axis] * volume.spacing[axis],
        ) < 1e-10,
      );
    }

    assert.deepEqual([...grid.vertical.centers], [5, 15]);
  } finally {
    reader.dispose();
  }
});

test('cells accept reversed latitude even when the volume projection cannot sample it', async () => {
  const data = fixture();

  data.array('values', [1, 2, 1], ['z', 'y', 'x'], [1, 2]);

  const reader = await openZarrGridViewReader(data.store, {
    field: 'values',
    layout: { axes: ['z', 'y', 'x'], origin: [0, -2, 0], spacing: [1, 2, 1], crs: 'EPSG:4326' },
  });

  try {
    const grid = await reader.readPrepared(0);
    const meshes = await prepareGridCells(grid, 1, [0, 3]);

    assert.equal(meshes.length, 2);
    assert.ok(meshes.every((mesh) => mesh.count === 1));
    await assert.rejects(readVolumeFrame(reader, 0), /north-up/);
  } finally {
    reader.dispose();
  }
});

test('preserves X-fastest cells and depth order when reversing north-first rows', () => {
  const sourceGrid = { path: '0', affine: [1, 0, -1, 0, -1, 1], arrayWidth: 2, arrayHeight: 2 };
  const resampling = createMercatorResampling(sourceGrid, { count: 2, origin: 0, spacing: -10 });
  const frame = {
    data: new Float32Array([10, 20, 30, -999, 100, 200, 300, 400]),
    shape: [2, 2, 2],
    stride: [4, 2, 1],
  };
  const volume = resampleVolumeFrame(frame, resampling, -999);

  assert.deepEqual(volume.dimensions, [2, 2, 2]);
  assert.ok(volume.spacing[0] > 0 && volume.spacing[1] > 0 && volume.spacing[2] < 0);
  assert.deepEqual(
    [...volume.values].map((value) => (Number.isNaN(value) ? value : Math.round(value))),
    [30, NaN, 10, 20, 300, 400, 100, 200],
  );
});

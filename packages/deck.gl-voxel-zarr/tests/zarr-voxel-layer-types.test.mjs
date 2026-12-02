import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * Checks the public constructor as a TypeScript consumer
 * rather than relying on source compilation.
 */
test('both render modes accept shared Zarr sources with their own display settings', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'zarr-layer-types-'));

  try {
    writeFileSync(
      path.join(directory, 'consumer.mts'),
      `
import {
  ZarrVoxelLayer,
  type GridReader,
  type ZarrCellLayerProps,
  type ZarrGridSourceOptions,
} from 'deck.gl-voxel-zarr';
declare const reader: GridReader;
const store = new Map<string, Uint8Array>();
const sourceOptions: ZarrGridSourceOptions = {
  field: '.',
  layout: { axes: ['z', 'y', 'x'], origin: [0, 0, 0], spacing: [1, 1, 1] },
};
new ZarrVoxelLayer({ id: 'volume', source: store, sourceOptions });
new ZarrVoxelLayer({
  id: 'cells',
  renderMode: 'cells',
  source: reader,
  palette: new Uint8Array([0, 0, 255, 255]),
  onSourceLoad: (view) => view.getDebugState(),
});
new ZarrVoxelLayer({
  id: 'opener',
  source: async (signal) => {
    signal.throwIfAborted();
    return store;
  },
  sourceOptions,
});
const cells: ZarrCellLayerProps = {
  id: 'shared-source',
  source: store,
  sourceOptions,
  renderMode: 'cells',
  palette: new Uint8Array(4),
  valueRange: [0, 10],
  fetch: (url, { request }) => fetch(new Request(url, request)),
  onGridLoad: (grid) => grid.dimensions,
};
new ZarrVoxelLayer(cells);
new ZarrVoxelLayer({
  ...cells,
  // @ts-expect-error Density belongs to volume rendering.
  density: 2,
});
new ZarrVoxelLayer({
  id: 'volume',
  source: store,
  // @ts-expect-error Frame preloading is no longer supported.
  preload: true,
});
// @ts-expect-error Cells need their display palette.
new ZarrVoxelLayer({ id: 'cells', source: reader, renderMode: 'cells' });
new ZarrVoxelLayer({
  id: 'cells',
  source: reader,
  renderMode: 'cells',
  palette: new Uint8Array(4),
  // @ts-expect-error Cells use physical clipping rather than normalized volume bounds.
  clipBounds: [0, 0, 0, 1, 1, 1],
});
`,
    );
    writeFileSync(
      path.join(directory, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          lib: ['ES2022', 'DOM', 'DOM.Iterable'],
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          exactOptionalPropertyTypes: true,
          noUncheckedIndexedAccess: true,
          skipLibCheck: true,
          noEmit: true,
          types: [],
          paths: {
            'deck.gl-voxel-zarr': [fileURLToPath(new URL('../dist/index.d.ts', import.meta.url))],
          },
        },
        include: ['consumer.mts'],
      }),
    );

    const compiler = fileURLToPath(
      new URL('./bin/tsc', import.meta.resolve('typescript/package.json')),
    );
    const result = spawnSync(
      process.execPath,
      [compiler, '--project', path.join(directory, 'tsconfig.json'), '--pretty', 'false'],
      { encoding: 'utf8' },
    );

    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

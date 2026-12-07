import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const packageEntry = fileURLToPath(new URL('../dist/index.d.ts', import.meta.url));
const compiler = fileURLToPath(
  new URL('./bin/tsc', import.meta.resolve('typescript/package.json')),
);
const imports = `import { VoxelLayer, type VoxelData, type CellMesh, type VoxelLayerProps } from '@developmentseed/deck.gl-voxel';
declare const volume: VoxelData;
declare const mesh: CellMesh;
declare const palette: Uint8Array;
`;

/** Checks a temporary consumer against public declarations with the installed compiler, then removes its files. */
function diagnostics(source) {
  const directory = mkdtempSync(path.join(tmpdir(), 'voxel-layer-types-'));
  try {
    writeFileSync(path.join(directory, 'consumer.mts'), source);
    writeFileSync(
      path.join(directory, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          lib: ['ES2022', 'DOM', 'DOM.Iterable'],
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          noUncheckedIndexedAccess: true,
          exactOptionalPropertyTypes: true,
          skipLibCheck: true,
          types: [],
          noEmit: true,
          paths: { '@developmentseed/deck.gl-voxel': [packageEntry] },
        },
        include: ['consumer.mts'],
      }),
    );
    const result = spawnSync(
      process.execPath,
      [compiler, '--project', path.join(directory, 'tsconfig.json'), '--pretty', 'false'],
      { encoding: 'utf8' },
    );
    assert.equal(result.error, undefined);
    return { status: result.status, output: result.stdout + result.stderr };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('the public constructor accepts valid renderer inputs and rejects mixed or incomplete inputs', () => {
  const source = `${imports}
new VoxelLayer({ id: 'dense', volume });
new VoxelLayer({ id: 'surface', renderMode: 'isosurface', volume, clipBounds: [0, 0, 0, 1, 1, 0.5] });
new VoxelLayer({ id: 'cells', renderMode: 'cells', mesh, palette, physicalClipBounds: [-Infinity, -Infinity, 10, Infinity, Infinity, 20] });
function inspect(props: VoxelLayerProps) {
  return props.renderMode === 'cells' ? props.mesh.count : props.volume.values.length;
}
inspect({ id: 'cells', renderMode: 'cells', mesh, palette });
// @ts-expect-error A volume or cell mesh is required.
new VoxelLayer({ id: 'missing-grid' });
// @ts-expect-error Cells require a palette.
new VoxelLayer({ id: 'missing-palette', renderMode: 'cells', mesh });
// @ts-expect-error A cell mesh requires cells mode.
new VoxelLayer({ id: 'missing-mode', mesh, palette });
// @ts-expect-error Cells cannot also receive a volume.
new VoxelLayer({ id: 'mixed', renderMode: 'cells', mesh, palette, volume });
// @ts-expect-error Cells require physical clipping bounds.
new VoxelLayer({ id: 'normalized-cells', renderMode: 'cells', mesh, palette, clipBounds: [0, 0, 0, 1, 1, 1] });
// @ts-expect-error Volumes require normalized clipping bounds.
new VoxelLayer({ id: 'physical-dense', volume, physicalClipBounds: [0, 0, 0, 1, 1, 1] });
// @ts-expect-error Only the declared rendering modes are supported.
new VoxelLayer({ id: 'unknown-mode', renderMode: 'other', volume });
`;
  const result = diagnostics(source);

  assert.equal(result.status, 0, result.output);
});

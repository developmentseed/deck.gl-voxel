import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareCellMesh, VoxelLayer } from '../dist/index.js';

const palette = new Uint8Array([50, 136, 189, 255]);
const mesh = await prepareCellMesh(
  {
    dimensions: [1, 1, 1],
    origin: [10, 20, 90],
    spacing: [2, -3, 5],
    values: new Float32Array([0.5]),
    valueDimensions: [1, 1, 1],
    valueResolutionScale: 1,
    validity: new Uint8Array([1]),
    ground: new Float32Array([100]),
    elevationScales: new Float32Array([0.01]),
  },
  1,
  [0, 1],
);

function renderCells(physicalClipBounds) {
  const layer = new VoxelLayer({
    id: 'geometry',
    renderMode: 'cells',
    mesh,
    palette,
    physicalClipBounds,
  }).renderLayers();
  layer.setState = (update) => {
    layer.state = { ...layer.state, ...update };
  };
  layer.updateState({ props: layer.props });
  return layer.renderLayers();
}

function cubeAttributes(geometry) {
  return {
    positions: (geometry.attributes.POSITION ?? geometry.attributes.positions).value,
    colors: (geometry.attributes.COLOR_0 ?? geometry.attributes.colors).value,
    indices: geometry.indices.value,
  };
}

test('rendered cell geometry is a closed unit cube with darker physical side faces', () => {
  const layer = renderCells();
  const { positions, colors, indices } = cubeAttributes(layer.props.mesh);
  const matrix = layer.props.modelMatrix;
  const points = Array.from({ length: positions.length / 3 }, (_, vertex) =>
    [0, 1, 2].map((axis) =>
      [0, 1, 2].reduce(
        (sum, column) => sum + matrix[column * 4 + axis] * positions[vertex * 3 + column],
        0,
      ),
    ),
  );
  for (const axis of [0, 1, 2]) {
    assert.equal(Math.min(...points.map((point) => point[axis])), -0.5);
    assert.equal(Math.max(...points.map((point) => point[axis])), 0.5);
  }
  const faceTriangles = new Map();
  const edges = new Map();
  for (let offset = 0; offset < indices.length; offset += 3) {
    const vertices = [...indices.subarray(offset, offset + 3)];
    const triangle = vertices.map((vertex) => points[vertex]);
    const faceAxis = [0, 1, 2].find((axis) =>
      triangle.every((point) => point[axis] === triangle[0][axis]),
    );
    assert.notEqual(faceAxis, undefined, 'every triangle lies on a cube face');
    const face = `${faceAxis}:${triangle[0][faceAxis]}`;
    faceTriangles.set(face, (faceTriangles.get(face) ?? 0) + 1);
    for (const vertex of vertices) {
      assert.deepEqual(
        [...colors.subarray(vertex * 3, vertex * 3 + 3)],
        new Array(3).fill(Math.fround(faceAxis === 2 ? 1 : 0.84)),
      );
    }
    for (const [from, to] of [
      [0, 1],
      [1, 2],
      [2, 0],
    ]) {
      const edge = [triangle[from].join(','), triangle[to].join(',')].sort().join('/');
      edges.set(edge, (edges.get(edge) ?? 0) + 1);
    }
  }
  assert.equal(faceTriangles.size, 6);
  assert.ok([...faceTriangles.values()].every((count) => count === 2));
  assert.ok(
    [...edges.values()].every((count) => count === 2),
    'cube has no open edges',
  );
});

test('XY cuts select a distinct reusable mesh while retaining the same unit geometry', () => {
  const full = renderCells();
  const sliced = renderCells([10.5, 17.5, 91, 11.5, 19.5, 94]);
  const anotherSlice = renderCells([10.25, 17.25, 90, 11.75, 19.75, 95]);
  assert.equal(full.props.cellAttributes.scaleSize, 1);
  assert.equal(sliced.props.cellAttributes.scaleSize, 6);
  assert.notEqual(sliced.props.mesh, full.props.mesh);
  assert.equal(anotherSlice.props.mesh, sliced.props.mesh);
  assert.equal(renderCells().props.mesh, full.props.mesh);
  assert.deepEqual(cubeAttributes(sliced.props.mesh), cubeAttributes(full.props.mesh));
  assert.deepEqual(sliced.props.modelMatrix, full.props.modelMatrix);
});

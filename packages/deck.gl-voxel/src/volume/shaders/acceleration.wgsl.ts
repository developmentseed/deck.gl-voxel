import { COARSE_BOUNDS_WORKGROUP_SIZE, SCALAR_BLOCK_SIZE } from '../acceleration.js';

/**
 * Each block stores [minimum, maximum, allCellsValid, unused]. Missing blocks have min > max.
 * The one-cell border covers every neighbor used by trilinear interpolation inside the block.
 * Group threads combine partial bounds with barriers to keep their reduction steps synchronized.
 */
export const blockBoundsShader = /* wgsl */ `
const BLOCK_SIZE = ${SCALAR_BLOCK_SIZE}u;

/** One extra cell on each side includes neighbors read by linear interpolation. */
const BORDER_CELLS = 1u;
const BORDERED_BLOCK_SIZE = BLOCK_SIZE + 2u * BORDER_CELLS;
const BORDERED_CELL_COUNT = BORDERED_BLOCK_SIZE * BORDERED_BLOCK_SIZE * BORDERED_BLOCK_SIZE;

/** These 64 shader executions share partial results for one block, using 1 KiB of shared memory. */
const WORKGROUP_THREADS = 64u;

/** Largest finite float32 value. Inverted limits mark a range with no valid cells. */
const MAX_FLOAT32 = bitcast<f32>(0x7f7fffffu);

@group(0) @binding(0) var source: texture_3d<f32>;
@group(0) @binding(1) var outputBounds: texture_storage_3d<rgba32float, write>;
var<workgroup> partialBounds: array<vec4f, WORKGROUP_THREADS>;

@compute @workgroup_size(WORKGROUP_THREADS)
fn main(@builtin(workgroup_id) blockIndex: vec3u, @builtin(local_invocation_index) threadIndex: u32) {
  let dimensions = textureDimensions(source);

  if (any(blockIndex * BLOCK_SIZE >= dimensions)) {
    if (threadIndex == 0u) {
      textureStore(outputBounds, vec3i(blockIndex), vec4f(MAX_FLOAT32, -MAX_FLOAT32, 0.0, 0.0));
    }

    return;
  }

  var valueBounds = vec4f(MAX_FLOAT32, -MAX_FLOAT32, 1.0, 0.0);

  for (var index = threadIndex; index < BORDERED_CELL_COUNT; index += WORKGROUP_THREADS) {
    let offset = vec3i(
      i32(index % BORDERED_BLOCK_SIZE),
      i32((index / BORDERED_BLOCK_SIZE) % BORDERED_BLOCK_SIZE),
      i32(index / (BORDERED_BLOCK_SIZE * BORDERED_BLOCK_SIZE))
    ) - vec3i(i32(BORDER_CELLS));
    let cellIndex = clamp(vec3i(blockIndex * BLOCK_SIZE) + offset, vec3i(0), vec3i(dimensions) - vec3i(1));
    let value = textureLoad(source, cellIndex, 0).xy;

    if (value.y > 0.0) {
      valueBounds.x = min(valueBounds.x, value.x);
      valueBounds.y = max(valueBounds.y, value.x);
    } else {
      valueBounds.z = 0.0;
    }
  }

  partialBounds[threadIndex] = valueBounds;
  workgroupBarrier();

  for (var stride = WORKGROUP_THREADS / 2u; stride > 0u; stride /= 2u) {
    if (threadIndex < stride) {
      let otherBounds = partialBounds[threadIndex + stride];
      partialBounds[threadIndex] = vec4f(
        min(partialBounds[threadIndex].x, otherBounds.x),
        max(partialBounds[threadIndex].y, otherBounds.y),
        min(partialBounds[threadIndex].z, otherBounds.z), 0.0
      );
    }

    workgroupBarrier();
  }

  if (threadIndex == 0u) {
    textureStore(outputBounds, vec3i(blockIndex), partialBounds[0]);
  }
}
`;

/**
 * Combines 2 × 2 × 2 summaries into each coarser level.
 * Input and output views address separate levels, so the GPU never reads a texel being written.
 */
export const coarseBoundsShader = /* wgsl */ `
/** Largest finite float32 value. Inverted limits mark a range with no valid cells. */
const MAX_FLOAT32 = bitcast<f32>(0x7f7fffffu);

@group(0) @binding(0) var source: texture_3d<f32>;
@group(0) @binding(1) var outputBounds: texture_storage_3d<rgba32float, write>;

@compute @workgroup_size(${COARSE_BOUNDS_WORKGROUP_SIZE}, ${COARSE_BOUNDS_WORKGROUP_SIZE}, ${COARSE_BOUNDS_WORKGROUP_SIZE})
fn main(@builtin(global_invocation_id) outputBlock: vec3u) {
  if (any(outputBlock >= textureDimensions(outputBounds))) {
    return;
  }

  var valueBounds = vec4f(MAX_FLOAT32, -MAX_FLOAT32, 1.0, 0.0);
  let lastBlockIndex = vec3i(textureDimensions(source)) - vec3i(1);

  for (var z = 0; z < 2; z++) {
    for (var y = 0; y < 2; y++) {
      for (var x = 0; x < 2; x++) {
        let childBlockIndex = min(vec3i(outputBlock * 2u) + vec3i(x, y, z), lastBlockIndex);
        let childBounds = textureLoad(source, childBlockIndex, 0);

        valueBounds = vec4f(
          min(valueBounds.x, childBounds.x), max(valueBounds.y, childBounds.y),
          min(valueBounds.z, childBounds.z), 0.0
        );
      }
    }
  }

  textureStore(outputBounds, vec3i(outputBlock), valueBounds);
}
`;

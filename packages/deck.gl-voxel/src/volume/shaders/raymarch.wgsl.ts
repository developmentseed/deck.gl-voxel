import { SCALAR_BLOCK_SIZE } from '../acceleration.js';

const linearSampling = /* wgsl */ `
  let base = vec3i(floor(p));
  let fraction = fract(p);
  var total = vec2f(0.0);

  for (var z = 0; z < 2; z++) {
    for (var y = 0; y < 2; y++) {
      for (var x = 0; x < 2; x++) {
        let offset = vec3i(x, y, z);
        let weights = mix(vec3f(1.0) - fraction, fraction, vec3f(offset));
        let value = loadScalar(base + offset);
        let weight = weights.x * weights.y * weights.z * value.y;

        total += vec2f(value.x * weight, weight);
      }
    }
  }

  return vec2f(total.x / max(total.y, MIN_INTERPOLATION_WEIGHT), total.y);`;

/**
 * Ray marches a 3D grid using normalized coordinates along each axis.
 * Bindings match {@link import('../resources.js').createVoxelResources}; uniform offsets
 * match {@link import('../uniforms.js').createVoxelUniforms}.
 * @see https://www.w3.org/TR/WGSL/#memory-layout
 */
export const voxelShader = /* wgsl */ `
const BLOCK_SIZE = ${SCALAR_BLOCK_SIZE}.0;
const EMPTY_REGION = 0u;
const SAMPLED_REGION = 1u;
const CONSTANT_REGION = 2u;

/** Positive divisor used when interpolation has no valid neighbors. */
const MIN_INTERPOLATION_WEIGHT = 1e-20;

/** Samples below this valid-data weight contribute no visible volume color. */
const MIN_VOLUME_VALID_WEIGHT = 1e-8;

/** Allows a small rounding error when checking that all surface neighbors are valid. */
const SURFACE_VALIDITY_TOLERANCE = 1e-5;

/** Each pass halves the remaining interval around a detected surface crossing. */
const SURFACE_REFINEMENT_STEPS = 8u;

/** Shorter normals use full brightness instead of dividing by a value near zero. */
const MIN_SURFACE_NORMAL_LENGTH = 1e-12;

/** Base brightness retained when the surface is seen edge-on. */
const SURFACE_BASE_BRIGHTNESS = 0.3;

/** Extra brightness for surfaces facing directly toward or away from the camera. */
const SURFACE_FACING_BRIGHTNESS = 0.7;

/** Smaller direction components are treated as parallel to a box face. */
const PARALLEL_DIRECTION_TOLERANCE = 1e-10;

/** Finite starting limit that ray intersections shorten to the nearest box boundary. */
const MAX_RAY_DISTANCE = 1e20;

/** Rounding margin equal to one millionth of the block's largest absolute value. */
const VALUE_BOUNDS_RELATIVE_PADDING = 1e-6;

/** Adds one ten-millionth of the displayed value range, covering rounding near zero. */
const VALUE_RANGE_PADDING = 1e-7;

/** Stop blending when no more than 0.5 percent of the background remains visible. */
const MAX_REMAINING_TRANSPARENCY = 0.005;
const OPACITY_STOP_THRESHOLD = 1.0 - MAX_REMAINING_TRANSPARENCY;

/**
 * Camera and style data packed by createVoxelUniforms. Boolean switches use 0 or 1.
 * Render mode is 0 for volume and 1 for isosurface. Color coordinate is 0 for values
 * and 1, 2, or 3 for the X, Y, or Z position.
 */
struct VoxelUniforms {
  clipToVolume: mat4x4f,
  viewport: vec4f,
  dimensions: vec3f,
  maxSteps: f32,
  clipMin: vec3f,
  clipMax: vec3f,
  valueRange: vec2f,
  density: f32,
  opacity: f32,
  stepSize: f32,
  nearestSampling: f32,
  hasSceneDepth: f32,
  colorCoordinate: f32,
  renderMode: f32,
  isovalue: f32,
  opacityUnitDistance: f32,
  volumeToView: mat4x4f,
  normalToView: mat4x4f,
  volumeToOpacity: mat4x4f,
};

@group(0) @binding(0) var<uniform> voxel: VoxelUniforms;
@group(0) @binding(1) var scalars: texture_3d<f32>;
@group(0) @binding(2) var transfer: texture_2d<f32>;
@group(0) @binding(3) var sceneDepth: texture_depth_2d;
@group(0) @binding(4) var scalarBounds: texture_3d<f32>;
@group(0) @binding(5) var opacityRanges: texture_2d<f32>;
@group(0) @binding(6) var volumeSampler: sampler;

/**
 * Covers the whole view with one triangle. Each covered pixel runs fragmentMain,
 * which checks where its ray hits the grid. This also works with the camera inside the grid.
 * @param index - Vertex number from 0 to 2.
 * @returns The four-number vertex position the GPU uses to place the triangle on screen.
 */
@vertex fn vertexMain(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
  let x = f32((index << 1u) & 2u);
  let y = f32(index & 2u);

  return vec4f(x * 2.0 - 1.0, y * 2.0 - 1.0, 0.0, 1.0);
}

/**
 * Converts normalized screen coordinates and projected depth to grid coordinates.
 * @param ndc - XY in [-1, 1], with Y increasing upward.
 * @param depth - Z in deck.gl's projection convention, with near at -1 and far at 1.
 * @returns A point measured relative to the grid. Its faces lie at 0 and 1.
 * @see https://www.w3.org/TR/webgpu/#coordinate-systems
 */
fn unproject(ndc: vec2f, depth: f32) -> vec3f {
  let p = voxel.clipToVolume * vec4f(ndc, depth, 1.0);

  return p.xyz / p.w;
}

/**
 * Finds where the camera ray enters and leaves the clipping box.
 * Checks parallel rays separately to avoid multiplying zero by infinity on a box face.
 * @param origin - Ray start in 0-to-1 grid coordinates.
 * @param direction - Direction of the ray as a vector with length 1.
 * @returns Entry and exit distances. An exit before the entry means the ray missed.
 */
fn intersectBox(origin: vec3f, direction: vec3f) -> vec2f {
  var entry = 0.0;
  var exit = MAX_RAY_DISTANCE;

  for (var axis = 0u; axis < 3u; axis++) {
    if (abs(direction[axis]) < PARALLEL_DIRECTION_TOLERANCE) {
      if (origin[axis] < voxel.clipMin[axis] || origin[axis] > voxel.clipMax[axis]) {
        return vec2f(1.0, -1.0);
      }
    } else {
      let a = (voxel.clipMin[axis] - origin[axis]) / direction[axis];
      let b = (voxel.clipMax[axis] - origin[axis]) / direction[axis];

      entry = max(entry, min(a, b));
      exit = min(exit, max(a, b));
    }
  }

  return vec2f(entry, exit);
}

/**
 * Looks up a cell in the GPU texture by its integer [x, y, z] indices.
 * Indices just outside the grid use the nearest edge cell.
 * @param index - Integer sample index, which may lie one cell outside an edge.
 * @returns The data value and a flag that is 1 for valid data or 0 for missing data.
 */
fn loadScalar(index: vec3i) -> vec2f {
  let bounded = clamp(index, vec3i(0), vec3i(voxel.dimensions) - vec3i(1));

  return textureLoad(scalars, bounded, 0).xy;
}

/**
 * Reads the nearest cell or blends its neighbors along X, Y and Z (trilinear interpolation).
 * Multiply by the cell counts to go from fractions of the grid to cell units. Subtract
 * half a cell so index 0 lines up with the center of the first cell. Missing cells are
 * left out of the blend.
 * @param position - Position in 0-to-1 grid coordinates.
 * @returns The value and how much of the blend had data. Zero means the sample is missing.
 */
fn sampleScalar(position: vec3f) -> vec2f {
  let p = position * voxel.dimensions - vec3f(0.5);

  if (voxel.nearestSampling > 0.5) {
    return loadScalar(vec3i(floor(p + vec3f(0.5))));
  }

${linearSampling}
}

/**
 * Linearly interpolates transfer-function entries at a normalized coordinate.
 * @param coordinate - How far along the color ramp to read, from 0 to 1.
 * @returns RGB before alpha is applied, plus alpha for the configured reference distance.
 */
fn sampleTransferFunction(coordinate: f32) -> vec4f {
  let width = f32(textureDimensions(transfer).x);
  let index = clamp(coordinate, 0.0, 1.0) * (width - 1.0);
  return textureSampleLevel(transfer, volumeSampler, vec2f((index + 0.5) / width, 0.5), 0.0);
}

/**
 * Gets RGB from the data value or an axis position. Opacity always comes from the data value.
 * @param value - Sample in the dataset's units, such as m/s.
 * @param position - Position in 0-to-1 grid coordinates.
 * @returns Color and opacity for the distance set by opacityUnitDistance.
 */
fn sampleColor(value: f32, position: vec3f) -> vec4f {
  let coordinate = (value - voxel.valueRange.x) / (voxel.valueRange.y - voxel.valueRange.x);
  var color = sampleTransferFunction(coordinate);

  if (voxel.colorCoordinate > 0.5) {
    let axis = u32(voxel.colorCoordinate) - 1u;

    color = vec4f(sampleTransferFunction(position[axis]).rgb, color.a);
  }

  return color;
}

/**
 * Checks whether the sample came from valid cells, with a small margin for rounding.
 * @param sample - Value and valid weight returned by sampleScalar.
 * @returns Whether almost all the weight comes from cells with data. This keeps a gap
 * from looking like a surface just because a few neighbors happened to have values.
 */
fn supportsSurface(sample: vec2f) -> bool {
  return sample.y >= 1.0 - SURFACE_VALIDITY_TOLERANCE;
}

/**
 * Narrows down where the value crosses the chosen level. Repeatedly sample the midpoint,
 * each time keeping the half that still contains the crossing.
 * @param first - First valid endpoint in 0-to-1 grid coordinates.
 * @param last - Valid endpoint on the other side of the level.
 * @param firstBelow - Whether the value at the first endpoint is below the level.
 * @returns A closer crossing position and a flag. Missing data inside the interval clears the flag.
 */
fn refineCrossing(first: vec3f, last: vec3f, firstBelow: bool) -> vec4f {
  var a = first;
  var b = last;

  for (var iteration = 0u; iteration < SURFACE_REFINEMENT_STEPS; iteration++) {
    let middle = (a + b) * 0.5;
    let value = sampleScalar(middle);

    if (!supportsSurface(value)) {
      return vec4f(0.0);
    }

    if ((value.x < voxel.isovalue) == firstBelow) {
      a = middle;
    } else {
      b = middle;
    }
  }

  return vec4f((a + b) * 0.5, 1.0);
}

/**
 * Walks along the ray until two consecutive valid samples cross the requested level.
 * A surface comes from a change in data values. Grid edges, clipping and gaps just limit the search.
 * @param origin - Ray start in 0-to-1 grid coordinates.
 * @param direction - Unit direction in grid coordinates.
 * @param start - Visible entry distance along the ray.
 * @param end - Exit distance, shortened if opaque geometry blocks the ray.
 * @param step - Distance between samples after applying the step limit.
 * @returns The first crossing position and a flag that is 0 if the ray missed.
 */
fn findIsosurface(origin: vec3f, direction: vec3f, start: f32, end: f32, step: f32) -> vec4f {
  var t = start;
  var previousPosition = origin + direction * t;
  var previous = sampleScalar(previousPosition);

  for (var i = 0u; i < u32(voxel.maxSteps); i++) {
    if (t >= end) {
      break;
    }

    t = min(t + step, end);

    let position = origin + direction * t;
    let current = sampleScalar(position);

    if (supportsSurface(previous) && supportsSurface(current) &&
        (previous.x < voxel.isovalue) != (current.x < voxel.isovalue)) {
      let crossing = refineCrossing(previousPosition, position, previous.x < voxel.isovalue);

      if (crossing.w > 0.5) {
        return crossing;
      }
    }

    previous = current;
    previousPosition = position;
  }

  return vec4f(0.0);
}

/**
 * Lights the surface from the camera. Nearby values tell us which way the surface faces.
 * If a neighbor is missing, use the center and the neighbor on the other side.
 * The normal points perpendicular to the surface. The normal matrix keeps it perpendicular
 * when cells are taller than they are wide or the model stretches or flips an axis.
 * @param position - Surface crossing in 0-to-1 grid coordinates.
 * @param direction - Viewing-ray direction in the same coordinates.
 * @returns Brightness from either side of the surface, with a minimum for edge-on views.
 * Uses full brightness if the nearby values don't give a usable normal.
 */
fn surfaceLighting(position: vec3f, direction: vec3f) -> f32 {
  let center = sampleScalar(position).x;
  var gradient = vec3f(0.0);

  for (var axis = 0u; axis < 3u; axis++) {
    let delta = 1.0 / voxel.dimensions[axis];
    var lowPosition = position;
    var highPosition = position;

    lowPosition[axis] = max(0.0, position[axis] - delta);
    highPosition[axis] = min(1.0, position[axis] + delta);

    let low = sampleScalar(lowPosition);
    let high = sampleScalar(highPosition);

    if (supportsSurface(low) && supportsSurface(high)) {
      gradient[axis] = (high.x - low.x) / (highPosition[axis] - lowPosition[axis]);
    } else if (supportsSurface(high) && highPosition[axis] > position[axis]) {
      gradient[axis] = (high.x - center) / (highPosition[axis] - position[axis]);
    } else if (supportsSurface(low) && position[axis] > lowPosition[axis]) {
      gradient[axis] = (center - low.x) / (position[axis] - lowPosition[axis]);
    }
  }

  let normal = (voxel.normalToView * vec4f(gradient, 0.0)).xyz;
  let normalLength = length(normal);

  if (normalLength <= MIN_SURFACE_NORMAL_LENGTH) {
    return 1.0;
  }

  let viewDirection = normalize((voxel.volumeToView * vec4f(direction, 0.0)).xyz);

  return SURFACE_BASE_BRIGHTNESS + SURFACE_FACING_BRIGHTNESS * abs(dot(normal / normalLength, viewDirection));
}

/**
 * Shades a pixel by tracing a ray through the volume or finding the first surface hit.
 * Turn canvas pixels into a position relative to this view. Flip Y because pixel Y
 * increases down the canvas while NDC Y increases upward. For the ray's Z endpoints
 * use -1 and 1, the near and far depths from deck.gl's camera projection.
 * A saved scene depth can also be passed to unproject to find where an opaque object blocks it.
 * @param pixel - Position in device pixels, measured from the canvas's top left.
 * @returns RGBA with RGB already multiplied by alpha. A missed ray leaves the pixel alone.
 */
@fragment fn fragmentMain(@builtin(position) pixel: vec4f) -> @location(0) vec4f {
  if ((voxel.renderMode < 0.5 && voxel.density == 0.0) ||
      voxel.opacity == 0.0 || any(voxel.clipMin >= voxel.clipMax)) {
    discard;
    return vec4f(0.0);
  }

  let uv = (pixel.xy - voxel.viewport.xy) / voxel.viewport.zw;
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);

  let origin = unproject(ndc, -1.0);
  let far = unproject(ndc, 1.0);
  let direction = normalize(far - origin);
  let hit = intersectBox(origin, direction);
  var end = min(hit.y, length(far - origin));

  if (voxel.hasSceneDepth > 0.5) {
    let depth = textureLoad(sceneDepth, vec2i(pixel.xy), 0);
    let surface = unproject(ndc, depth);

    end = min(end, dot(surface - origin, direction));
  }

  if (end <= hit.x) {
    discard;
    return vec4f(0.0);
  }

  let step = getMarchStep(direction, end - hit.x);

  if (voxel.renderMode > 0.5) {
    let crossing = findIsosurface(origin, direction, hit.x, end, step);

    if (crossing.w < 0.5) {
      discard;
      return vec4f(0.0);
    }

    let color = sampleColor(voxel.isovalue, crossing.xyz).rgb;
    let shaded = color * surfaceLighting(crossing.xyz, direction);

    return vec4f(shaded * voxel.opacity, voxel.opacity);
  }

  return marchVolume(origin, direction, hit.x, end, step) * voxel.opacity;
}

/**
 * Turns a step measured in cells into a distance along the ray in grid coordinates.
 * Uses larger steps if the ray would need more samples than the limit allows.
 * @param direction - Unit ray direction in 0-to-1 grid coordinates.
 * @param rayLength - Length of the visible ray in those same coordinates.
 * @returns Distance along the ray between samples.
 */
fn getMarchStep(direction: vec3f, rayLength: f32) -> f32 {
  let voxelsPerUnit = length(direction * voxel.dimensions);

  return max(voxel.stepSize / voxelsPerUnit, rayLength / voxel.maxSteps);
}

/** A block span that can be skipped, sampled normally, or blended as one constant value. */
struct RayRegion {
  constantValue: f32,
  kind: u32,
  distanceToBoundary: f32,
};

/**
 * Finds the largest alpha across all color entries touched by a scalar interval.
 * Two overlapping runs include opacity peaks between the endpoints. Slightly widened
 * bounds account for interpolation rounding, so only a zero maximum permits skipping.
 */
fn getMaximumOpacity(bounds: vec2f) -> f32 {
  let lastColorEntry = f32(textureDimensions(opacityRanges).x - 1u);
  let valueRangeSize = voxel.valueRange.y - voxel.valueRange.x;

  let padding = max(abs(bounds.x), abs(bounds.y)) * VALUE_BOUNDS_RELATIVE_PADDING +
    valueRangeSize * VALUE_RANGE_PADDING;
  let paddedRange = bounds + vec2f(-padding, padding);
  let normalizedRange = (paddedRange - vec2f(voxel.valueRange.x)) / valueRangeSize;
  let firstEntry = i32(floor(clamp(normalizedRange.x, 0.0, 1.0) * lastColorEntry));
  let lastEntry = i32(ceil(clamp(normalizedRange.y, 0.0, 1.0) * lastColorEntry));
  let tableRow = i32(firstLeadingBit(u32(lastEntry - firstEntry + 1)));
  let entriesPerRun = 1 << u32(tableRow);

  return max(
    textureLoad(opacityRanges, vec2i(firstEntry, tableRow), 0).r,
    textureLoad(opacityRanges, vec2i(lastEntry - entriesPerRun + 1, tableRow), 0).r
  );
}

/**
 * Constant blending requires valid data throughout the block and colors based on scalar values.
 * @param bounds - Packed [minimum, maximum, allCellsValid, unused] block summary.
 */
fn getRegionKind(bounds: vec4f) -> u32 {
  if (bounds.x > bounds.y || getMaximumOpacity(bounds.xy) == 0.0) {
    return EMPTY_REGION;
  }

  if (bounds.z > 0.5 && bounds.x == bounds.y && voxel.colorCoordinate < 0.5) {
    return CONSTANT_REGION;
  }

  return SAMPLED_REGION;
}

/**
 * Finds the largest enclosing block that remains empty or constant, allowing longer jumps.
 * Detailed blocks retain normal sampling. The boundary distance is measured from position
 * along the ray in normalized grid coordinates.
 */
fn getRayRegion(position: vec3f, direction: vec3f) -> RayRegion {
  let cellPosition = clamp(position * voxel.dimensions, vec3f(0.0), voxel.dimensions - vec3f(1.0));
  var blockIndex = vec3i(floor(cellPosition / BLOCK_SIZE));
  var blockBounds = textureLoad(scalarBounds, blockIndex, 0);
  let regionKind = getRegionKind(blockBounds);
  var mipLevel = 0u;

  if (regionKind != SAMPLED_REGION) {
    for (var coarserLevel = 1u; coarserLevel < textureNumLevels(scalarBounds); coarserLevel++) {
      let parentBlockIndex = blockIndex / 2;
      let parentBounds = textureLoad(scalarBounds, parentBlockIndex, i32(coarserLevel));
      if (getRegionKind(parentBounds) != regionKind) {
        break;
      }

      blockBounds = parentBounds;
      blockIndex = parentBlockIndex;
      mipLevel = coarserLevel;
    }
  }

  let cellsPerBlock = f32(u32(BLOCK_SIZE) << mipLevel);
  let blockStart = vec3f(blockIndex) * cellsPerBlock / voxel.dimensions;
  let blockEnd = min((vec3f(blockIndex) + vec3f(1.0)) * cellsPerBlock / voxel.dimensions, vec3f(1.0));
  var distanceToBoundary = MAX_RAY_DISTANCE;

  for (var axis = 0u; axis < 3u; axis++) {
    if (abs(direction[axis]) > PARALLEL_DIRECTION_TOLERANCE) {
      let boundaryPosition = select(blockStart[axis], blockEnd[axis], direction[axis] > 0.0);
      let axisDistance = (boundaryPosition - position[axis]) / direction[axis];

      distanceToBoundary = min(distanceToBoundary, max(0.0, axisDistance));
    }
  }

  return RayRegion(blockBounds.x, regionKind, distanceToBoundary);
}

/**
 * Blends samples from nearest to farthest. Each sample uses the opacity left by those ahead of it.
 * Reuses block summaries until the ray crosses a boundary. Skipped steps preserve the
 * sample positions and step budget, with the final partial step handled separately.
 * Constant regions combine identical samples and stop at the same original opacity cutoff.
 * The step counter includes skipped samples. Opacity distances include density and the
 * physical reference distance used by the color table.
 * @param origin - Ray start in 0-to-1 grid coordinates.
 * @param direction - Unit ray direction in grid coordinates.
 * @param start - Visible entry distance along the ray.
 * @param end - Visible exit distance along the ray.
 * @param step - Distance along the ray between samples.
 * @returns RGBA with RGB already multiplied by the accumulated alpha, before layer opacity.
 */
fn marchVolume(origin: vec3f, direction: vec3f, start: f32, end: f32, step: f32) -> vec4f {
  let opacityDirection = (voxel.volumeToOpacity * vec4f(direction, 0.0)).xyz;
  let opacityUnitsPerGridUnit = length(opacityDirection) / voxel.opacityUnitDistance;
  var accumulated = vec4f(0.0);
  var rayDistance = start;
  var stepsUsed = 0u;
  var regionExitDistance = start;
  var region = RayRegion(0.0, EMPTY_REGION, 0.0);

  loop {
    if (stepsUsed >= u32(voxel.maxSteps) || rayDistance >= end ||
        accumulated.a >= OPACITY_STOP_THRESHOLD) {
      break;
    }

    var sampleLength = min(step, end - rayDistance);
    let sampleDistance = rayDistance + sampleLength * 0.5;
    let position = origin + direction * sampleDistance;

    if (sampleDistance >= regionExitDistance) {
      region = getRayRegion(position, direction);
      regionExitDistance = sampleDistance + region.distanceToBoundary;
    }

    var stepCount = 1u;
    if (region.kind != SAMPLED_REGION) {
      let regionSteps = (regionExitDistance - sampleDistance) / step;
      let remainingSteps = (end - rayDistance) / step;
      let stepsInsideRegion = u32(max(1.0, floor(min(regionSteps, remainingSteps))));

      stepCount = min(stepsInsideRegion, u32(voxel.maxSteps) - stepsUsed);
    }

    if (region.kind == EMPTY_REGION) {
      rayDistance += f32(stepCount) * step;
      stepsUsed += stepCount;
      continue;
    }

    var sample: vec2f;
    if (region.kind == CONSTANT_REGION) {
      sample = vec2f(region.constantValue, 1.0);
      let alpha = sampleColor(sample.x, position).a;
      let opacityDistancePerStep = step * opacityUnitsPerGridUnit * voxel.density;

      if (alpha > 0.0 && alpha < 1.0 && opacityDistancePerStep > 0.0) {
        let stepsToOpacityLimit =
          log(MAX_REMAINING_TRANSPARENCY / (1.0 - accumulated.a)) /
          (log(1.0 - alpha) * opacityDistancePerStep);
        stepCount = u32(min(f32(stepCount), max(1.0, ceil(stepsToOpacityLimit))));
      } else if (alpha >= 1.0) {
        stepCount = 1u;
      }

      sampleLength = min(f32(stepCount) * step, end - rayDistance);
    } else {
      sample = sampleScalar(position);
    }

    if (sample.y > MIN_VOLUME_VALID_WEIGHT) {
      let color = sampleColor(sample.x, position);
      let alpha = correctOpacity(color.a, sampleLength * opacityUnitsPerGridUnit * voxel.density);
      accumulated += (1.0 - accumulated.a) * vec4f(color.rgb * alpha, alpha);
    }

    rayDistance += sampleLength;
    stepsUsed += select(1u, stepCount, region.kind == CONSTANT_REGION);
  }

  return accumulated;
}

/**
 * Adjusts opacity for the distance each sample covers. Two reference-length steps with
 * opacity 0.5 each leave 25% transparent, so one double-length step should have opacity 0.75.
 * @param alpha - Opacity from the RGBA entry for the distance set by opacityUnitDistance.
 * @param distance - Step length divided by the reference distance and multiplied by density.
 * @returns Opacity for this step.
 */
fn correctOpacity(alpha: f32, distance: f32) -> f32 {
  if (alpha >= 1.0) {
    return 1.0;
  }

  return 1.0 - pow(1.0 - alpha, distance);
}
`;

/**
 * Uses native filtering for volumes. Hardware interpolation weights can move surface edges,
 * so isosurface crossings retain manual interpolation.
 */
export const filteredVoxelShader = voxelShader.replace(
  linearSampling,
  /* wgsl */ `
  if (voxel.renderMode > 0.5) {
${linearSampling}
  }
  let total = textureSampleLevel(scalars, volumeSampler, position, 0.0).xy;
  return vec2f(total.x / max(total.y, MIN_INTERPOLATION_WEIGHT), total.y);`,
);

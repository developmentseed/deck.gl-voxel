import type { Viewport } from '@deck.gl/core';
import {
  getVoxelVolumeToCommon,
  type NormalizedClipBounds,
  type Vector3,
  type VoxelData,
} from '@developmentseed/deck.gl-voxel';
import { Matrix4 } from '@math.gl/core';

// Stop once the ray has collected enough opacity to identify a visible value.
// Picking the first nonempty sample would report almost transparent material.
const TOOLTIP_OPACITY_THRESHOLD = 0.1;

// Half-cell steps keep thin features pickable. Cap the work on each pointer move
// so a long ray through a large grid does not block panning.
const SAMPLES_PER_CELL = 2;
const MAX_PICK_STEPS = 2048;

// Eight checks place the surface within about 1/256 of the sampling step.
// More checks would add pointer work without a useful change in the label.
const SURFACE_REFINEMENT_STEPS = 8;

// Match the shader's missing-data rules. Ignore a sample when almost none of its
// neighbors contain data. A surface needs nearly all of them so gaps stay empty.
const MIN_VALID_WEIGHT = 1e-8;
const FULL_SUPPORT_TOLERANCE = 1e-5;

// A ray with almost no movement along an axis is treated as parallel to its faces.
// This avoids dividing by a tiny value while checking whether it enters the grid.
const PARALLEL_RAY_TOLERANCE = 1e-10;

/** The volume sample shown in the hover tooltip. */
export interface VolumeSample {
  /** Sampled value in the dataset's units, such as m/s for wind speed. */
  readonly value: number;

  /** Height in meters before display stretching. Negative values lie below the field's reference surface. */
  readonly elevationMeters: number;
}

/**
 * Traces a line from the camera through the cursor into the volume. A pixel can mix several
 * depths, so report the point where the samples first add up to 10% opacity.
 * The pointer comes in CSS pixels. Convert it to the camera's -1 to 1 X and Y range
 * to find the near and far points of that line. Flip Y because CSS pixels count downward.
 *
 * @param volume - Grid currently drawn in Web Mercator coordinates.
 * @param viewport - Current deck.gl camera and view size in CSS pixels.
 * @param pixel - Pointer position in CSS pixels from the upper left.
 * @param modelMatrix - The display transform, including the height stretch.
 * @param transferFunction - Color table with opacity chosen by data value.
 * @param valueRange - Data values for the first and last table entries.
 * @param density - How quickly opacity builds up in the displayed volume.
 * @param verticalScale - Reader's scale from meters to map Z units before display stretching.
 * @param clipBounds - Kept grid fractions, matching the renderer's current cuts.
 * @param isovalue - When supplied pick the first surface at this value with valid data on both sides.
 * @returns A sample for the tooltip or undefined when the ray finds no visible contribution.
 */
export function pickVolumeSample(
  volume: VoxelData,
  viewport: Viewport,
  pixel: readonly [number, number],
  modelMatrix: Matrix4,
  transferFunction: Uint8Array,
  valueRange: readonly [number, number],
  density: number,
  verticalScale: number,
  clipBounds: NormalizedClipBounds = [0, 0, 0, 1, 1, 1],
  isovalue?: number,
): VolumeSample | undefined {
  const { origin, spacing, dimensions } = volume;

  if (
    !origin ||
    !spacing ||
    (density === 0 && isovalue === undefined) ||
    viewport.width <= 0 ||
    viewport.height <= 0
  ) {
    return undefined;
  }

  const extent: Vector3 = [
    dimensions[0] * spacing[0],
    dimensions[1] * spacing[1],
    dimensions[2] * spacing[2],
  ];
  const clipToGrid = new Matrix4(viewport.viewProjectionMatrix)
    .multiplyRight(getVoxelVolumeToCommon({ volume, modelMatrix }, viewport))
    .invert();
  const screenX = (2 * pixel[0]) / viewport.width - 1;
  const screenY = 1 - (2 * pixel[1]) / viewport.height;
  const near = clipToGrid.transformAsPoint([screenX, screenY, -1]);
  const far = clipToGrid.transformAsPoint([screenX, screenY, 1]);
  const [x = NaN, y = NaN, z = NaN] = near;
  const [farX = NaN, farY = NaN, farZ = NaN] = far;
  const direction: Vector3 = [farX - x, farY - y, farZ - z];

  if (![x, y, z, ...direction].every(Number.isFinite)) {
    return undefined;
  }

  const interval = intersectGrid([x, y, z], direction, clipBounds);

  if (!interval) {
    return undefined;
  }

  const [entry, exit] = interval;
  const voxelsPerUnit = Math.hypot(
    direction[0] * dimensions[0],
    direction[1] * dimensions[1],
    direction[2] * dimensions[2],
  );
  const opacityUnitsPerStep =
    Math.hypot(direction[0] * extent[0], direction[1] * extent[1], direction[2] * extent[2]) /
    Math.abs(spacing[2]);
  const step = Math.max(1 / (SAMPLES_PER_CELL * voxelsPerUnit), (exit - entry) / MAX_PICK_STEPS);

  if (isovalue !== undefined) {
    const pointAt = (t: number): Vector3 => [
      x + direction[0] * t,
      y + direction[1] * t,
      z + direction[2] * t,
    ];
    let previousT = entry;
    let previous = sampleValue(volume, pointAt(entry), true);

    for (let index = 0; index < MAX_PICK_STEPS && previousT < exit; index++) {
      const currentT = Math.min(previousT + step, exit);
      const current = sampleValue(volume, pointAt(currentT), true);
      const previousBelow = previous !== undefined && previous < isovalue;
      const currentBelow = current !== undefined && current < isovalue;

      if (previous !== undefined && current !== undefined && previousBelow !== currentBelow) {
        let low = previousT,
          high = currentT;
        const below = previousBelow;
        let supported = true;

        for (let iteration = 0; iteration < SURFACE_REFINEMENT_STEPS; iteration++) {
          const middle = (low + high) / 2;
          const value = sampleValue(volume, pointAt(middle), true);

          if (value === undefined) {
            supported = false;
            break;
          }

          const middleBelow = value < isovalue;

          if (middleBelow === below) {
            low = middle;
          } else {
            high = middle;
          }
        }

        if (supported) {
          const position = pointAt((low + high) / 2);

          return {
            value: isovalue,
            elevationMeters: (origin[2] + position[2] * extent[2]) / verticalScale,
          };
        }
      }

      previousT = currentT;
      previous = current;
    }

    return undefined;
  }

  const last = transferFunction.length / 4 - 1;
  let opacity = 0;
  let t = entry;

  for (let index = 0; index < MAX_PICK_STEPS && t < exit; index++) {
    const distance = Math.min(step, exit - t);
    const middle = t + distance / 2;
    const position: Vector3 = [
      x + direction[0] * middle,
      y + direction[1] * middle,
      z + direction[2] * middle,
    ];
    const value = sampleValue(volume, position);

    if (value !== undefined) {
      const normalized = (value - valueRange[0]) / (valueRange[1] - valueRange[0]);
      const coordinate = Math.max(0, Math.min(1, normalized)) * last;
      const lower = Math.floor(coordinate);
      const a = transferFunction[4 * lower + 3] ?? 0;
      const b = transferFunction[4 * Math.min(lower + 1, last) + 3] ?? 0;
      const alpha = (a + (b - a) * (coordinate - lower)) / 255;

      opacity += (1 - opacity) * (1 - (1 - alpha) ** (distance * opacityUnitsPerStep * density));

      if (opacity >= TOOLTIP_OPACITY_THRESHOLD) {
        return {
          value,
          elevationMeters: (origin[2] + position[2] * extent[2]) / verticalScale,
        };
      }
    }

    t += distance;
  }

  return undefined;
}

/** Shows shallow depths in centimeters or meters, without changing the field's physical vertical reference. */
export function formatElevation(meters: number, surface?: 'ocean' | 'ground'): string {
  if (meters === 0) {
    return surface === 'ground'
      ? 'At ground surface'
      : surface === 'ocean'
        ? 'At sea surface'
        : '0 m elevation';
  }

  const distance = Math.abs(meters);
  const label =
    distance < 1
      ? `${(distance * 100).toFixed(1)} cm`
      : distance < 1000
        ? `${distance.toFixed(distance < 10 ? 2 : 1)} m`
        : `${(distance / 1000).toFixed(1)} km`;

  return meters < 0
    ? `${label} below ${surface === 'ground' ? 'ground' : surface === 'ocean' ? 'sea surface' : 'sea level'}`
    : `${label} elevation`;
}

/**
 * Finds where the line from the camera enters and leaves the grid.
 * @param origin - Near point in 0-to-1 grid coordinates.
 * @param direction - Vector from the near point to the far point.
 * @returns Entry and exit as fractions of the whole line or undefined if it misses the grid.
 */
function intersectGrid(
  origin: Vector3,
  direction: Vector3,
  bounds: NormalizedClipBounds,
): readonly [number, number] | undefined {
  let entry = 0;
  let exit = 1;

  for (const axis of [0, 1, 2] as const) {
    if (Math.abs(direction[axis]) < PARALLEL_RAY_TOLERANCE) {
      if (origin[axis] < bounds[axis] || origin[axis] > (bounds[axis + 3] ?? 1)) {
        return undefined;
      }
    } else {
      const a = (bounds[axis] - origin[axis]) / direction[axis];
      const b = ((bounds[axis + 3] ?? 1) - origin[axis]) / direction[axis];

      entry = Math.max(entry, Math.min(a, b));
      exit = Math.min(exit, Math.max(a, b));
    }
  }

  return exit > entry ? [entry, exit] : undefined;
}

/**
 * Blends the eight nearby cells in the same way as the volume shader. Missing cells
 * do not contribute. Isosurface picking requires data from every contributing cell
 * so a gap cannot create a false surface.
 * @param volume - Grid whose flat array changes X fastest.
 * @param position - Position in 0-to-1 grid coordinates.
 * @returns The blended value or undefined when the neighbors do not contain enough data.
 */
function sampleValue(
  volume: VoxelData,
  position: Vector3,
  requireFullSupport = false,
): number | undefined {
  const [width, height, depth] = volume.dimensions;
  const px = position[0] * width - 0.5;
  const py = position[1] * height - 0.5;
  const pz = position[2] * depth - 0.5;
  const x0 = Math.floor(px);
  const y0 = Math.floor(py);
  const z0 = Math.floor(pz);
  const fx = px - x0;
  const fy = py - y0;
  const fz = pz - z0;
  let sum = 0;
  let weight = 0;

  for (let z = 0; z < 2; z++) {
    for (let y = 0; y < 2; y++) {
      for (let x = 0; x < 2; x++) {
        const ix = Math.max(0, Math.min(width - 1, x0 + x));
        const iy = Math.max(0, Math.min(height - 1, y0 + y));
        const iz = Math.max(0, Math.min(depth - 1, z0 + z));
        const value = volume.values[ix + width * (iy + height * iz)];
        const w = (x === 0 ? 1 - fx : fx) * (y === 0 ? 1 - fy : fy) * (z === 0 ? 1 - fz : fz);

        if (value !== undefined && Number.isFinite(value) && value !== volume.noDataValue) {
          sum += value * w;
          weight += w;
        }
      }
    }
  }

  return weight > MIN_VALID_WEIGHT && (!requireFullSupport || weight >= 1 - FULL_SUPPORT_TOLERANCE)
    ? sum / weight
    : undefined;
}

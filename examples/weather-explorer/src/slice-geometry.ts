import type { NormalizedClipBounds, Vector3 } from '@developmentseed/deck.gl-voxel';
import { Matrix4 } from '@math.gl/core';

/** Keeps the full grid before any slices are applied. */
export const FULL_BOUNDS: NormalizedClipBounds = [0, 0, 0, 1, 1, 1];
export type SliceAxis = 0 | 1 | 2;

// The camera adds a fourth value called W. Dividing X and Y by W makes distant
// objects look smaller. Keep W until faces are clipped so an edge behind the
// camera cannot turn into a large shape across the screen.
type ClipPoint = readonly [number, number, number, number];

// The camera can see between -W and W along each of X, Y and Z. These six
// standard clip planes trim faces to that visible box before converting to pixels.
const CLIP_PLANES: readonly ClipPoint[] = [
  [1, 0, 0, 1],
  [-1, 0, 0, 1],
  [0, 1, 0, 1],
  [0, -1, 0, 1],
  [0, 0, 1, 1],
  [0, 0, -1, 1],
];

// Values below this are too close to zero for a safe divide. This is a check on
// camera calculations and slice fractions rather than a distance in meters.
const DIVISION_TOLERANCE = 1e-12;

// If a whole axis projects to less than two pixels it is too hard to drag along
// that line. Use a vertical drag instead with 180 pixels covering the full axis.
const MIN_AXIS_DRAG_PIXELS = 2;
const FALLBACK_DRAG_PIXELS = 180;

/** One visible cut, projected into viewport-local browser pixels. */
export interface SliceFace {
  readonly axis: SliceAxis;
  readonly side: 0 | 1;
  readonly points: readonly (readonly [number, number])[];
}

/** Trims a polygon against the camera's six visible limits before converting it to pixels. */
function clipFace(input: readonly ClipPoint[]): ClipPoint[] {
  let polygon = [...input];

  for (const plane of CLIP_PLANES) {
    const output: ClipPoint[] = [];
    const distance = (point: ClipPoint) =>
      point[0] * plane[0] + point[1] * plane[1] + point[2] * plane[2] + point[3] * plane[3];
    let previous = polygon.at(-1);

    if (!previous) {
      break;
    }

    let previousDistance = distance(previous);

    for (const point of polygon) {
      const pointDistance = distance(point);

      if (previousDistance >= 0 !== pointDistance >= 0) {
        const t = previousDistance / (previousDistance - pointDistance);

        output.push([
          previous[0] + t * (point[0] - previous[0]),
          previous[1] + t * (point[1] - previous[1]),
          previous[2] + t * (point[2] - previous[2]),
          previous[3] + t * (point[3] - previous[3]),
        ]);
      }

      if (pointDistance >= 0) {
        output.push(point);
      }

      previous = point;
      previousDistance = pointDistance;
    }

    polygon = output;
  }

  return polygon;
}

/**
 * Projects cut faces into browser pixels with the renderer's grid-to-camera matrix.
 * The result is ordered from back to front so the nearest face receives the pointer.
 * Width and height use CSS pixels from the viewer rather than canvas device pixels.
 */
export function projectSliceFaces(
  matrix: readonly number[],
  bounds: NormalizedClipBounds,
  width: number,
  height: number,
): SliceFace[] {
  const transform = new Matrix4(matrix);
  const faces: { face: SliceFace; depth: number }[] = [];

  for (const axis of [0, 1, 2] as const) {
    const candidates = [];

    for (const side of [0, 1] as const) {
      const center: [number, number, number] = [
        (bounds[0] + bounds[3]) / 2,
        (bounds[1] + bounds[4]) / 2,
        (bounds[2] + bounds[5]) / 2,
      ];
      center[axis] = bounds[axis + side * 3] ?? side;

      const clipCenter = transform.transform([...center, 1]);
      // The sign tells us whether moving outward from this face moves away
      // from the camera. Matrix columns contain X, Y, Z and W changes for an axis.
      const facesCamera =
        (side === 0 ? -1 : 1) *
          ((transform[axis * 4 + 2] ?? 0) * (clipCenter[3] ?? 0) -
            (clipCenter[2] ?? 0) * (transform[axis * 4 + 3] ?? 0)) <
        0;

      const faceAxes = ([0, 1, 2] as const).filter((value) => value !== axis);
      const corners: ClipPoint[] = [];

      for (const corner of [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
      ]) {
        const point: [number, number, number] = [...center];

        faceAxes.forEach((dimension, index) => {
          point[dimension] = bounds[dimension + (corner[index] ?? 0) * 3] ?? 0;
        });

        const clip = transform.transform([...point, 1]);

        corners.push([clip[0] ?? 0, clip[1] ?? 0, clip[2] ?? 0, clip[3] ?? 0]);
      }

      const clipped = clipFace(corners).filter((point) => point[3] > DIVISION_TOLERANCE);

      if (clipped.length < 3) {
        continue;
      }

      const points: [number, number][] = clipped.map((point) => [
        ((point[0] / point[3] + 1) * width) / 2,
        ((1 - point[1] / point[3]) * height) / 2,
      ]);
      const depth =
        clipped.reduce((total, point) => total + point[2] / point[3], 0) / clipped.length;

      candidates.push({ face: { axis, side, points }, depth, facesCamera });
    }

    const frontFaces = candidates.filter((candidate) => candidate.facesCamera);

    // Keep the back faces available when the camera is inside the grid.
    faces.push(...(frontFaces.length ? frontFaces : candidates));
  }

  return faces.sort((a, b) => b.depth - a.depth).map((entry) => entry.face);
}

/** Keeps cuts inside the retained range. Keyboard cuts snap to cell edges. Pointer cuts move freely. */
export function moveSlice(
  bounds: NormalizedClipBounds,
  axis: SliceAxis,
  side: 0 | 1,
  fraction: number,
  count: number,
  snap = true,
): NormalizedClipBounds {
  const next: [number, number, number, number, number, number] = [...bounds];
  const step = snap ? 1 / count : 0;
  const low = side === 0 ? 0 : bounds[axis] + step;
  const high = side === 1 ? 1 : (bounds[axis + 3] ?? 1) - step;
  const clamped = Math.max(
    low,
    Math.min(high, snap ? Math.round(fraction * count) / count : fraction),
  );

  next[axis + side * 3] =
    Math.abs(clamped - low) < DIVISION_TOLERANCE
      ? low
      : Math.abs(clamped - high) < DIVISION_TOLERANCE
        ? high
        : clamped;

  return next;
}

/** Keeps a grabbed point attached to its cut plane under perspective projection. */
export interface SliceDrag {
  readonly fractionAt: (x: number, y: number) => number;
}

/**
 * Keeps the point under the pointer attached to its face while the face moves.
 * Perspective changes the distance on screen as the face gets closer to the camera
 * so a fixed pixels-per-cell conversion would make the cut drift away from the pointer.
 * All pointer positions are CSS pixels measured from the viewport's upper left.
 */
export function createSliceDrag(
  matrix: readonly number[],
  axis: SliceAxis,
  fraction: number,
  width: number,
  height: number,
  x: number,
  y: number,
): SliceDrag | undefined {
  const transform = new Matrix4(matrix);
  const inverse = transform.clone().invert();
  const unproject = (z: number): Vector3 | undefined => {
    const point = inverse.transform([(2 * x) / width - 1, 1 - (2 * y) / height, z, 1]);
    const w = point[3] ?? 0;

    if (Math.abs(w) < DIVISION_TOLERANCE) {
      return undefined;
    }

    return [(point[0] ?? 0) / w, (point[1] ?? 0) / w, (point[2] ?? 0) / w];
  };
  const near = unproject(-1);
  // A second point inside the camera range defines the same pointer ray. Using
  // the far plane itself can fail when that plane lies infinitely far away.
  const far = unproject(0.5);

  if (!near || !far || Math.abs(far[axis] - near[axis]) < DIVISION_TOLERANCE) {
    return undefined;
  }

  const grabFractionAlongRay = (fraction - near[axis]) / (far[axis] - near[axis]);
  const grabbed: Vector3 = [
    near[0] + grabFractionAlongRay * (far[0] - near[0]),
    near[1] + grabFractionAlongRay * (far[1] - near[1]),
    near[2] + grabFractionAlongRay * (far[2] - near[2]),
  ];

  const clip = transform.transform([...grabbed, 1]);
  const clipX = clip[0] ?? 0;
  const clipY = clip[1] ?? 0;
  const clipW = clip[3] ?? 0;

  if (clipW <= 0) {
    return undefined;
  }

  const axisX = transform[axis * 4] ?? 0;
  const axisY = transform[axis * 4 + 1] ?? 0;
  const axisW = transform[axis * 4 + 3] ?? 0;
  const screenX = ((axisX * clipW - clipX * axisW) * width) / (2 * clipW * clipW);
  const screenY = (-(axisY * clipW - clipY * axisW) * height) / (2 * clipW * clipW);
  const projectedAxisLengthSquared = screenX * screenX + screenY * screenY;

  return {
    fractionAt(pointerX, pointerY) {
      if (pointerX === x && pointerY === y) {
        return fraction;
      }

      // An axis pointing into the camera cannot track screen movement, so use a vertical drag instead.
      if (projectedAxisLengthSquared < MIN_AXIS_DRAG_PIXELS ** 2) {
        return fraction - (pointerY - y) / FALLBACK_DRAG_PIXELS;
      }

      const movement =
        ((pointerX - x) * screenX + (pointerY - y) * screenY) / projectedAxisLengthSquared;
      const targetX = (2 * (x + movement * screenX)) / width - 1;
      const targetY = 1 - (2 * (y + movement * screenY)) / height;
      const denominatorX = axisX - targetX * axisW;
      const denominatorY = axisY - targetY * axisW;
      // Use the screen direction with the larger divide value. The other
      // direction can be almost zero when the axis points sideways or upward.
      const fractionChange =
        Math.abs(denominatorX) > Math.abs(denominatorY)
          ? (targetX * clipW - clipX) / denominatorX
          : (targetY * clipW - clipY) / denominatorY;

      if (!Number.isFinite(fractionChange) || clipW + fractionChange * axisW <= 0) {
        return movement > 0 ? 1 : 0;
      }

      return fraction + fractionChange;
    },
  };
}

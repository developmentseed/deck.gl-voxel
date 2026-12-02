import type { Viewport } from '@deck.gl/core';
import { Matrix4 } from '@math.gl/core';
import type { Vector3 } from '../types.js';
import { type CellRunBounds, writeClippedCellRunBounds } from './bounds.js';
import { displayElevation, physicalElevation } from './elevation.js';
import { cellValue, cellVerticalEdge } from './grid.js';
import { CELL_RUN_OFFSETS, CELL_RUN_STRIDE } from './run-layout.js';
import type { CellClipBounds, CellHit, CellMesh, CellPickingRay } from './types.js';

/**
 * Converts a pointer position into the ray used by cell picking.
 * Pass CSS pixels relative to the viewport's upper-left corner, not the page or drawing buffer.
 * The result uses displayed common XYZ, including any ground-relative height stretch.
 * @returns A ray for cell picking, or undefined for an empty view or nonfinite coordinates.
 */
export function getCellPickingRay(
  viewport: Viewport,
  pixel: readonly [number, number],
): CellPickingRay | undefined {
  if (viewport.width <= 0 || viewport.height <= 0 || !pixel.every(Number.isFinite)) {
    return undefined;
  }
  const inverse = new Matrix4(viewport.viewProjectionMatrix).invert();
  const x = (pixel[0] / viewport.width) * 2 - 1;
  const y = 1 - (pixel[1] / viewport.height) * 2;
  const near = inverse.transformAsPoint([x, y, -1]);
  const far = inverse.transformAsPoint([x, y, 1]);
  const origin: Vector3 = [near[0] ?? 0, near[1] ?? 0, near[2] ?? 0];
  const direction: Vector3 = [
    (far[0] ?? 0) - origin[0],
    (far[1] ?? 0) - origin[1],
    (far[2] ?? 0) - origin[2],
  ];
  return [...origin, ...direction].every(Number.isFinite) ? { origin, direction } : undefined;
}

/**
 * Picks disjoint chunks front to back, skipping meshes whose displayed bounds cannot contain a nearer hit.
 * Bounds must use the same exaggeration and common coordinates as the supplied ray.
 */
export function pickCellCollection<
  T extends {
    readonly mesh: CellMesh;
    readonly bounds: readonly [number, number, number, number, number, number];
  },
>(
  items: readonly T[],
  ray: { origin: Vector3; direction: Vector3 },
  exaggeration: number,
  visibleBins = 0xffffffff,
  clipBounds?: CellClipBounds,
): { item: T; hit: CellHit } | undefined {
  const candidates: { item: T; entryRayParameter: number }[] = [];
  for (const item of items) {
    let entryRayParameter = 0,
      exitRayParameter = Infinity;
    for (const axis of [0, 1, 2] as const) {
      const low = item.bounds[axis],
        high = item.bounds[axis + 3] ?? low,
        direction = ray.direction[axis],
        origin = ray.origin[axis];
      if (Math.abs(direction) < 1e-15) {
        if (origin < low || origin > high) {
          exitRayParameter = -1;
          break;
        }
      } else {
        const lowerPlaneParameter = (low - origin) / direction,
          upperPlaneParameter = (high - origin) / direction;
        entryRayParameter = Math.max(
          entryRayParameter,
          Math.min(lowerPlaneParameter, upperPlaneParameter),
        );
        exitRayParameter = Math.min(
          exitRayParameter,
          Math.max(lowerPlaneParameter, upperPlaneParameter),
        );
      }
    }
    if (entryRayParameter <= exitRayParameter && exitRayParameter >= 0) {
      candidates.push({ item, entryRayParameter });
    }
  }
  candidates.sort((a, b) => a.entryRayParameter - b.entryRayParameter);
  let nearest: { item: T; hit: CellHit } | undefined;
  for (const candidate of candidates) {
    if (nearest && candidate.entryRayParameter >= nearest.hit.rayParameter) {
      break;
    }
    const hit = pickCellMesh(candidate.item.mesh, ray, exaggeration, visibleBins, clipBounds);
    if (hit && (!nearest || hit.rayParameter < nearest.hit.rayParameter)) {
      nearest = { item: candidate.item, hit };
    }
  }
  return nearest;
}

/**
 * Picks the nearest cuboid surface using the renderer's bins, ground transform and native mask.
 * A ray starting inside a kept cuboid hits its exit face. The camera's near plane does not add a surface.
 * @param ray - Origin and direction in displayed common XYZ. The direction need not be normalized.
 * A hit on a slice boundary samples just inside the kept cell, so it never reports a removed sample.
 * @param clipBounds - The same common-XY, physical-meter-Z bounds supplied to VoxelLayer.physicalClipBounds.
 */
export function pickCellMesh(
  mesh: CellMesh,
  ray: { origin: Vector3; direction: Vector3 },
  exaggeration: number,
  visibleBins = 0xffffffff,
  clipBounds?: CellClipBounds,
): CellHit | undefined {
  const { grid, instances } = mesh;
  let nearestRayParameter = Number.POSITIVE_INFINITY,
    hit: CellHit | undefined;
  const runBounds: CellRunBounds = [0, 0, 0, 0, 0, 0];
  for (let i = 0; i < instances.length; i += CELL_RUN_STRIDE) {
    const x = instances[i + CELL_RUN_OFFSETS.x] ?? 0,
      y = instances[i + CELL_RUN_OFFSETS.y] ?? 0,
      ground = instances[i + CELL_RUN_OFFSETS.ground] ?? 0;
    if (!(visibleBins & (1 << (instances[i + CELL_RUN_OFFSETS.bin] ?? 0)))) {
      continue;
    }
    if (!writeClippedCellRunBounds(mesh, i / CELL_RUN_STRIDE, runBounds, clipBounds)) {
      continue;
    }
    const scale = instances[i + CELL_RUN_OFFSETS.elevationScale] ?? 1;
    let entryRayParameter = 0,
      exitRayParameter = Infinity,
      inside = true;
    for (const axis of [0, 1, 2] as const) {
      const low =
        axis === 2 ? displayElevation(runBounds[2], ground, exaggeration) * scale : runBounds[axis];
      const high =
        axis === 2
          ? displayElevation(runBounds[5], ground, exaggeration) * scale
          : (runBounds[axis + 3] ?? low);
      if (low >= high) {
        exitRayParameter = -1;
        break;
      }
      const origin = ray.origin[axis],
        direction = ray.direction[axis];
      inside &&= origin > low && origin < high;
      if (Math.abs(direction) < 1e-15) {
        if (origin < low || origin > high) {
          exitRayParameter = -1;
          break;
        }
      } else {
        const lowerPlaneParameter = (low - origin) / direction,
          upperPlaneParameter = (high - origin) / direction;
        entryRayParameter = Math.max(
          entryRayParameter,
          Math.min(lowerPlaneParameter, upperPlaneParameter),
        );
        exitRayParameter = Math.min(
          exitRayParameter,
          Math.max(lowerPlaneParameter, upperPlaneParameter),
        );
      }
    }
    const rayParameter = inside ? exitRayParameter : entryRayParameter;
    if (
      entryRayParameter > exitRayParameter ||
      exitRayParameter < 0 ||
      rayParameter >= nearestRayParameter
    ) {
      continue;
    }
    const position: Vector3 = [
      ray.origin[0] + rayParameter * ray.direction[0],
      ray.origin[1] + rayParameter * ray.direction[1],
      ray.origin[2] + rayParameter * ray.direction[2],
    ];
    const physicalZ = physicalElevation(position[2] / scale, ground, exaggeration);
    const ix = Math.round(x / grid.spacing[0]),
      iy = Math.round(y / grid.spacing[1]);
    const physicalLow = runBounds[2],
      physicalHigh = runBounds[5];
    const inset = Math.min(Math.abs(grid.spacing[2]) * 1e-7, (physicalHigh - physicalLow) / 4);
    const insideZ = Math.max(
      physicalLow + inset,
      Math.min(
        physicalHigh - inset,
        physicalZ + Math.sign(ray.direction[2]) * (inside ? -inset : inset),
      ),
    );
    let iz = Math.max(
      0,
      Math.min(grid.dimensions[2] - 1, Math.floor((insideZ - grid.origin[2]) / grid.spacing[2])),
    );

    if (grid.verticalBounds) {
      iz = -1;

      for (let z = 0; z < grid.dimensions[2]; z++) {
        const first = cellVerticalEdge(grid, ix, iy, z, false);
        const last = cellVerticalEdge(grid, ix, iy, z, true);

        if (insideZ >= Math.min(first, last) && insideZ < Math.max(first, last)) {
          iz = z;
          break;
        }
      }

      if (iz === -1) {
        continue;
      }
    }

    nearestRayParameter = rayParameter;
    hit = {
      rayParameter,
      value: cellValue(grid, ix, iy, iz),
      physicalZ,
      groundZ: ground,
      position,
      index: [ix, iy, iz],
    };
  }
  return hit;
}

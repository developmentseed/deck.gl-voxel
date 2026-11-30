import type { Vector3 } from '../types.js';
import { type CellRunBounds, writeClippedCellRunBounds } from './bounds.js';
import { displayElevation } from './elevation.js';
import { CELL_RUN_OFFSETS, CELL_RUN_STRIDE } from './run-layout.js';
import type { CellClipBounds, CellMesh } from './types.js';

/** Compact stock-mesh attributes. Arrays remain caller-owned and preserve source run order. */
export interface CellAttributes {
  /** Displayed centers in the supplied grid frame, stored Z/Y/X. This helper does not rebase the origin. */
  readonly positions: Float32Array | Float64Array;
  /** Common-unit dimensions: height alone, or [height, 0, Y size, 0, 0, X size] for partial XY cuts. */
  readonly scales: Float32Array;
  /** Number of scale components retained per run. */
  readonly scaleSize: 1 | 6;
  /** Constant positive common-space X/Y dimensions used by the height-only layout. */
  readonly footprint: readonly [number, number];
  /** Index of each surviving run in CellMesh.instances, counted in runs rather than floats. */
  readonly runIndices: Uint32Array;
  readonly count: number;
  /** Retained adapter bytes, excluding the source mesh and palette colors. */
  readonly bytes: number;
}

/** Writes clipped bounds for a visible run. Callers must ignore bounds when false is returned. */
function writeVisibleRunBounds(
  mesh: CellMesh,
  run: number,
  visibleBins: number,
  clip: CellClipBounds | undefined,
  bounds: CellRunBounds,
): boolean {
  const offset = run * CELL_RUN_STRIDE;
  if (!(visibleBins & (1 << (mesh.instances[offset + CELL_RUN_OFFSETS.bin] ?? 0)))) {
    return false;
  }
  return writeClippedCellRunBounds(mesh, run, bounds, clip);
}

/**
 * Converts runs to closed-cuboid attributes without changing native coverage or source values.
 * Centers use Z/Y/X order so height can fill a stock matrix column without storing two zeroes per run.
 * Clipping occurs in common X/Y and physical Z before ground-relative exaggeration.
 * Cache returned arrays by mesh identity and options; camera movement does not affect them.
 * @param exaggeration - Positive stretch about each run's physical ground elevation.
 * @param visibleBins - Bit mask of retained display categories.
 * @param clipBounds - Kept common X/Y and physical-meter Z bounds; infinities leave axes unbounded.
 * @param positionPrecision - Float64 by default; use float32 only with suitably small local common coordinates.
 * @returns Newly owned attributes for nonempty, visible cuboids in CellLayer's fixed local basis.
 * @throws If exaggeration, the mesh run count, or the ordering of clip bounds is invalid.
 */
export function prepareCellAttributes(
  mesh: CellMesh,
  exaggeration = 1,
  visibleBins = 0xffffffff,
  clipBounds?: CellClipBounds,
  positionPrecision: 'float32' | 'float64' = 'float64',
): CellAttributes {
  if (
    !Number.isFinite(exaggeration) ||
    exaggeration <= 0 ||
    !Number.isInteger(mesh.binCount) ||
    mesh.binCount < 1 ||
    mesh.binCount > 32 ||
    !Number.isSafeInteger(mesh.count) ||
    mesh.count < 0 ||
    mesh.instances.length !== mesh.count * CELL_RUN_STRIDE
  ) {
    throw new Error('Cell geometry requires positive exaggeration and a complete run array.');
  }
  if (
    clipBounds &&
    (clipBounds.length !== 6 ||
      clipBounds.some((value) => typeof value !== 'number' || Number.isNaN(value)) ||
      clipBounds[0] > clipBounds[3] ||
      clipBounds[1] > clipBounds[4] ||
      clipBounds[2] > clipBounds[5])
  ) {
    throw new Error('Cell clip bounds must be ordered common X/Y and physical-meter Z bounds.');
  }
  const bounds: CellRunBounds = [0, 0, 0, 0, 0, 0],
    footprint: readonly [number, number] = [
      Math.fround(Math.abs(mesh.grid.spacing[0])),
      Math.fround(Math.abs(mesh.grid.spacing[1])),
    ],
    allBins = mesh.binCount === 32 ? -1 : (1 << mesh.binCount) - 1;
  let count = mesh.count,
    scaleSize: 1 | 6 = 1;
  if (clipBounds || (visibleBins & allBins) !== allBins) {
    count = 0;
    for (let run = 0; run < mesh.count; run++) {
      if (!writeVisibleRunBounds(mesh, run, visibleBins, clipBounds, bounds)) {
        continue;
      }
      count++;
      if (
        Math.fround(bounds[3] - bounds[0]) !== footprint[0] ||
        Math.fround(bounds[4] - bounds[1]) !== footprint[1]
      ) {
        scaleSize = 6;
      }
    }
  }
  const PositionArray = positionPrecision === 'float32' ? Float32Array : Float64Array;
  const positions = new PositionArray(count * 3),
    scales = new Float32Array(count * scaleSize),
    runIndices = new Uint32Array(count);
  let index = 0;
  for (let run = 0; run < mesh.count; run++) {
    if (!writeVisibleRunBounds(mesh, run, visibleBins, clipBounds, bounds)) {
      continue;
    }
    const offset = run * CELL_RUN_STRIDE,
      ground = mesh.instances[offset + CELL_RUN_OFFSETS.ground] ?? 0,
      scale = mesh.instances[offset + CELL_RUN_OFFSETS.elevationScale] ?? 1,
      lowZ = displayElevation(bounds[2], ground, exaggeration) * scale,
      highZ = displayElevation(bounds[5], ground, exaggeration) * scale,
      position = index * 3,
      target = index * scaleSize;
    positions[position] = (lowZ + highZ) / 2;
    positions[position + 1] = (bounds[1] + bounds[4]) / 2;
    positions[position + 2] = (bounds[0] + bounds[3]) / 2;
    scales[target] = highZ - lowZ;
    if (scaleSize === 6) {
      scales[target + 2] = bounds[4] - bounds[1];
      scales[target + 5] = bounds[3] - bounds[0];
    }
    runIndices[index] = run;
    index++;
  }
  return {
    positions,
    scales,
    scaleSize,
    footprint,
    runIndices,
    count,
    bytes: positions.byteLength + scales.byteLength + runIndices.byteLength,
  };
}

/** Input objects remain immutable while their converted attributes are cached. */
export interface CellPreparationOptions {
  readonly mesh: CellMesh;
  readonly palette: Uint8Array;
  readonly exaggeration?: number;
  readonly visibleBins?: number;
  readonly clipBounds?: CellClipBounds;
}

/** Cached geometry and binary attributes borrowed by the stock mesh sublayer. */
export interface PreparedCells {
  readonly exaggeration: number;
  readonly visibleBins: number;
  readonly clipBounds: CellClipBounds | undefined;
  readonly palette: Uint8Array;
  /** Coarse common-space XY offset shared by nearby tiles; Z stays unshifted. */
  readonly commonOrigin: Vector3;
  readonly geometry: CellAttributes;
  readonly data: {
    readonly length: number;
    readonly attributes: {
      readonly getPosition: { readonly value: Float32Array | Float64Array; readonly size: number };
      readonly instanceScales: { readonly value: Float32Array; readonly size: number };
      readonly getColor: {
        readonly value: Uint8Array;
        readonly size: number;
        readonly normalized: true;
      };
    };
  };
}

/** Holds the latest conversion per retained source mesh; source-cache eviction lets the entry be collected. */
const preparedCellsByMesh = new WeakMap<CellMesh, PreparedCells>();

function sameBounds(a: CellClipBounds | undefined, b: CellClipBounds | undefined): boolean {
  return a === b || Boolean(a && b && a.every((value, index) => value === b[index]));
}

/**
 * Reuses geometry for palette-only updates and camera movement.
 * XY is rebased before float32 conversion because stock shaders add cube corners before subtracting the camera origin.
 * Small footprints would otherwise lose precision at large map coordinates.
 */
export function prepareCells(props: CellPreparationOptions): PreparedCells {
  const { mesh, palette, clipBounds } = props;
  const exaggeration = props.exaggeration ?? 1,
    visibleBins = props.visibleBins ?? 0xffffffff;
  if (palette.length < 4 || palette.length > 128 || palette.length !== mesh.binCount * 4) {
    throw new Error('CellLayer requires one RGBA palette entry per mesh bin.');
  }
  const cached = preparedCellsByMesh.get(mesh);
  const sameGeometry =
    cached &&
    cached.exaggeration === exaggeration &&
    cached.visibleBins === visibleBins &&
    sameBounds(cached.clipBounds, clipBounds);
  if (sameGeometry && cached.palette === palette) {
    return cached;
  }
  const commonOrigin: Vector3 = cached?.commonOrigin ?? [
    Math.floor(mesh.grid.origin[0]),
    Math.floor(mesh.grid.origin[1]),
    0,
  ];
  let geometry: CellAttributes;
  if (sameGeometry) {
    geometry = cached.geometry;
  } else {
    const localMesh: CellMesh = {
      ...mesh,
      grid: {
        ...mesh.grid,
        origin: [
          mesh.grid.origin[0] - commonOrigin[0],
          mesh.grid.origin[1] - commonOrigin[1],
          mesh.grid.origin[2],
        ],
      },
    };
    const localClip: CellClipBounds | undefined = clipBounds
      ? [
          clipBounds[0] - commonOrigin[0],
          clipBounds[1] - commonOrigin[1],
          clipBounds[2],
          clipBounds[3] - commonOrigin[0],
          clipBounds[4] - commonOrigin[1],
          clipBounds[5],
        ]
      : undefined;
    geometry = prepareCellAttributes(localMesh, exaggeration, visibleBins, localClip, 'float32');
  }
  const colors = new Uint8Array(geometry.count * 4);
  for (let instance = 0; instance < geometry.count; instance++) {
    const run = geometry.runIndices[instance] ?? 0,
      source = (mesh.instances[run * CELL_RUN_STRIDE + CELL_RUN_OFFSETS.bin] ?? 0) * 4,
      target = instance * 4;
    colors[target] = palette[source] ?? 0;
    colors[target + 1] = palette[source + 1] ?? 0;
    colors[target + 2] = palette[source + 2] ?? 0;
    colors[target + 3] = 255;
  }
  const attributes: PreparedCells['data']['attributes'] = {
    getPosition: sameGeometry
      ? cached.data.attributes.getPosition
      : { value: geometry.positions, size: 3 },
    instanceScales: sameGeometry
      ? cached.data.attributes.instanceScales
      : { value: geometry.scales, size: geometry.scaleSize },
    getColor: { value: colors, size: 4, normalized: true },
  };
  const result: PreparedCells = {
    exaggeration,
    visibleBins,
    clipBounds: clipBounds
      ? [clipBounds[0], clipBounds[1], clipBounds[2], clipBounds[3], clipBounds[4], clipBounds[5]]
      : undefined,
    palette,
    commonOrigin,
    geometry,
    data: { length: geometry.count, attributes },
  };
  preparedCellsByMesh.set(mesh, result);
  return result;
}

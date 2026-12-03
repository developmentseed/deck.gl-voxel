import type { Vector3 } from '../types.js';
import { type CellRunBounds, writeClippedCellRunBounds } from './bounds.js';
import { displayElevation } from './elevation.js';
import { CELL_RUN_OFFSETS, CELL_RUN_STRIDE, MAX_CELL_BINS } from './run-layout.js';
import type { CellClipBounds, CellMesh } from './types.js';

// Each palette entry is four bytes in red/green/blue/alpha order. Cells render
// opaquely even if the input palette contains a different alpha value.
const RGBA_COMPONENTS = 4;
const OPAQUE_ALPHA = 255;

/** Attributes for the stock mesh renderer. The caller owns the arrays and run order stays unchanged. */
export interface CellAttributes {
  /**
   * Displayed centers in Z/Y/X order. Coordinates use the supplied grid origin.
   * XY keeps the supplied origin rather than shifting positions for float32 precision.
   */
  readonly positions: Float32Array | Float64Array;

  /** Common-unit dimensions: height alone, or [height, 0, Y size, 0, 0, X size] for partial XY cuts. */
  readonly scales: Float32Array;

  /** One size value per box for height only or six values when X/Y sizes also change. */
  readonly scaleSize: 1 | 6;

  /** Constant positive common-space X/Y dimensions used by the height-only layout. */
  readonly footprint: readonly [number, number];

  /** Index of each surviving run in CellMesh.instances, counted in runs rather than floats. */
  readonly runIndices: Uint32Array;
  readonly count: number;

  /** Bytes kept by these arrays. Excludes the source mesh and palette. */
  readonly bytes: number;
}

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
 * Converts visible cell runs to box attributes without changing source values or cell coverage.
 * Positions use Z/Y/X order because the stock mesh matrix applies height through its first column.
 * Clips X/Y in common units and Z in physical meters before stretching heights about the ground.
 * The caller owns the returned arrays. Camera movement does not require preparing them again.
 * @param exaggeration - Positive stretch about each run's physical ground elevation.
 * @param visibleBins - Bit mask of kept display categories.
 * @param clipBounds - Common X/Y and physical-meter Z bounds to keep. Infinities leave axes unbounded.
 * @param positionPrecision - Float64 by default. Use float32 after shifting XY to a nearby origin.
 * @returns Arrays for nonempty visible boxes in the coordinate order used by CellLayer.
 * @throws If exaggeration or mesh run count or clip bounds are invalid.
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
    mesh.binCount > MAX_CELL_BINS ||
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

  // JavaScript shifts wrap at 32 bits so (1 << 32) would set only bit zero.
  // Signed -1 has all 32 bits set and represents every bin at the maximum count.
  const bounds: CellRunBounds = [0, 0, 0, 0, 0, 0],
    footprint: readonly [number, number] = [
      Math.fround(Math.abs(mesh.grid.spacing[0])),
      Math.fround(Math.abs(mesh.grid.spacing[1])),
    ],
    allBins = mesh.binCount === MAX_CELL_BINS ? -1 : (1 << mesh.binCount) - 1;
  let count = mesh.count,
    scaleSize: 1 | 6 = 1;

  if (clipBounds || mesh.grid.horizontalBounds || (visibleBins & allBins) !== allBins) {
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
        // Usually all boxes have the same width and length so only their height
        // needs storing. A slice can cut their width or length too. Store the
        // six values expected by the stock mesh renderer for that case.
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

/** Keep input arrays unchanged so cached attributes stay valid. */
export interface CellPreparationOptions {
  readonly mesh: CellMesh;
  readonly palette: Uint8Array;
  readonly exaggeration?: number;
  readonly visibleBins?: number;
  readonly clipBounds?: CellClipBounds;
}

/** Cached geometry and instance attributes used by the stock mesh sublayer. */
export interface PreparedCells {
  readonly exaggeration: number;
  readonly visibleBins: number;
  readonly clipBounds: CellClipBounds | undefined;
  readonly palette: Uint8Array;

  /** XY origin subtracted before float32 conversion. Z stays unchanged. */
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

// The cache must not keep a mesh alive after its owner releases it.
const preparedCellsByMesh = new WeakMap<CellMesh, PreparedCells>();

function sameBounds(a: CellClipBounds | undefined, b: CellClipBounds | undefined): boolean {
  return a === b || Boolean(a && b && a.every((value, index) => value === b[index]));
}

/**
 * Reuses geometry when only the palette or camera changes.
 * Subtracts a nearby XY origin before converting positions to float32.
 * Stock mesh shaders add box corners before subtracting the camera origin.
 * Without this shift small cells can lose their shape at large map coordinates.
 */
export function prepareCells(props: CellPreparationOptions): PreparedCells {
  const { mesh, palette, clipBounds } = props;
  const exaggeration = props.exaggeration ?? 1,
    visibleBins = props.visibleBins ?? 0xffffffff;

  if (
    palette.length < RGBA_COMPONENTS ||
    palette.length > MAX_CELL_BINS * RGBA_COMPONENTS ||
    palette.length !== mesh.binCount * RGBA_COMPONENTS
  ) {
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

  // Round the nearby XY origin down to a whole map unit so it stays fixed for
  // nearby meshes. Subtract it before converting positions to float32. deck.gl
  // adds it back when drawing so the cells keep their original map positions.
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
        ...(mesh.grid.horizontalBounds && {
          horizontalBounds: [
            mesh.grid.horizontalBounds[0] - commonOrigin[0],
            mesh.grid.horizontalBounds[1] - commonOrigin[1],
            mesh.grid.horizontalBounds[2] - commonOrigin[0],
            mesh.grid.horizontalBounds[3] - commonOrigin[1],
          ],
        }),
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

  const colors = new Uint8Array(geometry.count * RGBA_COMPONENTS);

  for (let instance = 0; instance < geometry.count; instance++) {
    const run = geometry.runIndices[instance] ?? 0,
      source =
        (mesh.instances[run * CELL_RUN_STRIDE + CELL_RUN_OFFSETS.bin] ?? 0) * RGBA_COMPONENTS,
      target = instance * RGBA_COMPONENTS;

    colors[target] = palette[source] ?? 0;
    colors[target + 1] = palette[source + 1] ?? 0;
    colors[target + 2] = palette[source + 2] ?? 0;
    colors[target + 3] = OPAQUE_ALPHA;
  }

  const attributes: PreparedCells['data']['attributes'] = {
    getPosition: sameGeometry
      ? cached.data.attributes.getPosition
      : { value: geometry.positions, size: 3 },
    instanceScales: sameGeometry
      ? cached.data.attributes.instanceScales
      : { value: geometry.scales, size: geometry.scaleSize },
    getColor: { value: colors, size: RGBA_COMPONENTS, normalized: true },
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

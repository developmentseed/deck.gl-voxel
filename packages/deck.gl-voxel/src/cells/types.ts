import type { LayerProps } from '@deck.gl/core';
import type { Vector3 } from '../types.js';

/**
 * A native cell grid with optional coarser XY scalar values. Native XYZ indices use X-fastest order.
 * XY uses deck.gl common coordinates. Z and ground use physical meters before height stretching.
 * The origin is the outside corner of the first cell. Spacing may be negative.
 * verticalBounds replaces regular Z geometry when native intervals or column heights are supplied.
 */
export interface CellGrid {
  readonly dimensions: Vector3;
  readonly origin: Vector3;
  readonly spacing: Vector3;

  /**
   * Optional XY corners [firstX, firstY, lastX, lastY] in common units.
   * The order follows grid indices even when spacing is negative.
   * Only the first and last cells use these edges so coarse sampling can cover
   * source boundaries without moving the interior samples. These are geometry
   * bounds rather than the physicalClipBounds used for interactive slicing.
   */
  readonly horizontalBounds?: readonly [number, number, number, number];

  /**
   * Physical meter endpoints when native cells have unequal heights or column-dependent positions.
   * An 'axis' has two endpoints per Z index. 'columns' has two per native sample in X-fastest order.
   * Omit for regular origin and spacing. NaN endpoints leave a cell empty.
   */
  readonly verticalBounds?: { readonly layout: 'axis' | 'columns'; readonly values: Float64Array };

  /** Scalar values in X-fastest order, or the entries selected by valueIndices after compaction. */
  readonly values: Float32Array;

  /** Sorted flat indices into the full stored scalar grid, one for each compacted entry in values. */
  readonly valueIndices?: Uint32Array;

  /** XYZ shape of the stored scalar grid before compaction. Z keeps native resolution. */
  readonly valueDimensions: Vector3;

  /** Native cells along each XY axis covered by one stored scalar cell. */
  readonly valueResolutionScale: number;

  /**
   * Native XYZ validity, independent of the scalar overview. A set bit or nonzero byte marks a measured cell.
   * Supply one byte per native cell, or ceil(native cell count / 8) bytes when bit-packed.
   */
  readonly validity: Uint8Array;

  /** Packed validity uses the least-significant bit first within each byte. @default false */
  readonly validityIsBitPacked?: boolean;

  /** Ground elevation in physical meters, with native width × height entries in X-fastest XY order. */
  readonly ground: Float32Array;

  /** Common-space units per physical meter, with one entry per native Y row. */
  readonly elevationScales: Float32Array;
}

/**
 * Merged vertical runs with immutable input arrays that remain owned by the caller.
 * Each run stores [xOffset, yOffset, zStart, zEnd, ground, bin, elevationScale, reserved].
 * XY offsets are relative to the grid origin. Z ends and ground are physical meters.
 * The renderer converts each run to a cuboid. Count is the number of runs, not native samples.
 */
export interface CellMesh {
  readonly grid: CellGrid;
  readonly instances: Float32Array;
  readonly count: number;
  readonly bytes: number;
  readonly binCount: number;
}

/** Kept common-space X/Y and physical-meter Z bounds, ordered min XYZ then max XYZ. Unbounded axes may use infinities. */
export type CellClipBounds = readonly [number, number, number, number, number, number];

/** A line in displayed common coordinates, starting at the camera's near plane. */
export interface CellPickingRay {
  readonly origin: Vector3;

  /** Vector from the near plane to the far plane. Its length is not normalized. */
  readonly direction: Vector3;
}

/** Nearest displayed opaque hit, in the same common coordinates as the camera ray. */
export interface CellHit {
  /** Parameter t in origin + t * direction. It is a length only when direction is normalized. */
  readonly rayParameter: number;
  readonly value: number;

  /** Hit elevation in physical meters, before ground-relative height stretching. */
  readonly physicalZ: number;

  /** Ground elevation in physical meters. */
  readonly groundZ: number;
  readonly position: Vector3;
  readonly index: Vector3;
}

/** Settings for opaque stock-mesh cells with physical clipping before ground-relative height stretching. */
export type VoxelCellLayerProps = LayerProps & {
  /** Prepared cell mesh. The caller keeps ownership of its immutable arrays. */
  readonly mesh: CellMesh;

  /** One RGBA entry per prepared bin. Output is opaque. Pass a new array when colors change. */
  readonly palette: Uint8Array;

  /** Positive vertical stretch relative to each column's ground elevation. @default 1 */
  readonly exaggeration?: number;

  /**
   * One visibility bit per palette bin with bit zero selecting the first bin.
   * The default has all 32 bits set so every prepared category is visible.
   * @default 0xffffffff
   */
  readonly visibleBins?: number;
  readonly renderMode: 'cells';
  readonly volume?: never;
  readonly clipBounds?: never;

  /** Kept common-XY and physical-meter-Z bounds. Infinities leave axes unbounded. */
  readonly physicalClipBounds?: CellClipBounds;
};

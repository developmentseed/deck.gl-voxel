import type { Vector3, VoxelData, VoxelGeometry } from 'deck.gl-voxel';
import type { Array as ZarrArray } from 'zarrita';
import type { VoxelDebugState } from '../diagnostics.js';
import type { GridReader } from '../grid/reader.js';
import type { ZarrGridLayout, ZarrGridReaderOptions } from '../grid/source-options.js';
import type { PreparedGrid } from '../grid/types.js';
import type { GridViewReader } from '../grid/view-reader.js';
import type { MercatorResamplingPlan } from '../projection/mercator-resampling.js';
import type { Axis } from '../zarr/coordinates.js';

export type { Axis } from '../zarr/coordinates.js';

/** Placement for plain Zarr. Shared by the volume and cell renderers. */
export type ZarrVolumeLayout = ZarrGridLayout;

/** Field selection and preparation settings shared by both renderers. */
export type ZarrVolumeReaderOptions = ZarrGridReaderOptions;

/** Reads dense frames or camera views from an opened field, including custom derived data. */
export interface VolumeReader {
  /** Present for Zarr fields prepared through the shared source path. Custom dense readers may omit it. */
  readonly gridReader?: GridReader;
  /** Reads shared native samples for cells without first regularizing them as a volume. */
  readPrepared?(frameIndex: number, options?: VolumeViewOptions): Promise<PreparedGrid>;

  /**
   * Grid bounds used to select chunks for the camera
   * Custom readers that only load whole frames can leave this out
   */
  readonly geometry?: VoxelGeometry | undefined;

  /** Optional camera read that returns a grid with NaN outside the selected chunks */
  readView?(frameIndex: number, options: VolumeViewOptions): Promise<VoxelData>;

  /** Inspects the latest foreground view. Reading diagnostics never triggers I/O. */
  getDebugState?(): VoxelDebugState | undefined;

  /** Releases owned resources and cancels pending reads. */
  dispose?(): void;

  /** Number of frames. An array with no time axis has one frame. */
  readonly frameCount: number;

  /**
   * Reads the whole grid for one time step. The returned array stores one X row after
   * another, then one XY plane after another along Z. Geometry uses the consuming layer's
   * coordinates. Readers may reuse cached results, so treat returned values as read-only.
   * @param frameIndex - Zero-based time index. Use zero for a field with no time axis.
   * @param signal - Cancels the read.
   * @returns Dense values and geometry for the requested frame.
   * @throws {Error} If the index is invalid or the read fails. Aborts reject with the signal reason.
   */
  readFrame(frameIndex: number, signal?: AbortSignal): Promise<VoxelData>;
}

/**
 * Camera query where [0, 0, 0] and [1, 1, 1] are opposite corners of the volume
 * volumeToClip transforms those coordinates to the camera's [x, y, z, w] coordinates
 * A point is inside the camera bounds when x, y and z each lie between -w and w
 * Keep w until after visibility checks so boxes crossing behind the camera are handled correctly
 */
export interface VolumeViewOptions {
  /** Fixed non-spatial indices. Time is selected by frameIndex. */
  readonly selection?: Readonly<Record<number, number>>;
  /** Native grid progress for the cells renderer. Receives the same interpreted selection as volume. */
  readonly onGridProgress?: ((grid: PreparedGrid) => void) | undefined;

  readonly volumeToClip: readonly number[];
  readonly signal: AbortSignal;
  readonly clipBounds?: readonly [number, number, number, number, number, number];
  /**
   * Partial grids with NaN where data has not loaded
   * Treat the values as read-only because the renderer and reader can retain the grid
   * Loading finishes when readView resolves
   */
  readonly onProgress?: (volume: VoxelData) => void;
  /**
   * Added to each chunk's screen-center distance priority, with lower totals starting first
   * Background reads use a larger offset so queued visible reads start before them
   * This does not interrupt reads that have already started
   * @default 0
   */
  readonly priority?: number;
}

/** Decoded chunk access and geometry used by dense view assembly. */
export interface VolumeViewSource {
  readonly array: Pick<ZarrArray<'float32'>, 'chunks' | 'getChunk'>;
  readonly axes: readonly Axis[];
  readonly dimensions: Vector3;
  readonly geometry: VoxelGeometry;
  readonly frameCount: number;
  readonly fixedDimensionIndices: Readonly<Record<number, number>>;
  readonly resampling: MercatorResamplingPlan | undefined;
  readonly noDataValue: number | undefined;
  readonly maxCacheBytes: number;
  readonly maxRequests: number;
}

/** Custom scalar chunks with the same camera selection, cache and map projection as Zarr fields */
export interface ChunkedVolumeReaderOptions {
  readonly geometry: VoxelGeometry;
  readonly frameCount: number;
  /**
   * Cell counts per chunk in XYZ order
   * Edge chunks must return the same number of values as interior chunks
   * Pad cells beyond the grid bounds, which the reader ignores when copying into the grid
   */
  readonly chunkDimensions: Vector3;
  /**
   * Treat XY origin and spacing as longitude and latitude degrees, with rows running north to south
   * Z uses meters and increases upward
   */
  readonly geographic?: boolean;
  /**
   * Maximum cell count for both the full grid and each padded chunk
   * Each Float32 grid uses four bytes per cell, and progress results allocate new grids
   * Geographic reads also use one readiness byte per source cell
   * Cached chunks and previous results use additional memory outside this limit
   * @default 2000000
   */
  readonly maxCells?: number;
  /**
   * Byte limit for cached decoded chunks
   * Displayed grids and pending work are outside this limit
   * @default 67108864
   */
  readonly maxCacheBytes?: number;
  /**
   * Maximum number of readChunk calls running at once
   * @default 6
   */
  readonly maxRequests?: number;
  /**
   * Returns one padded chunk with X changing fastest, followed by Y and then Z
   * Coordinates identify chunks rather than cells, so [1, 0, 0] is the second chunk along X
   * The reader may cache this array, so do not change its values after returning it
   */
  readonly readChunk: (
    frameIndex: number,
    coordinates: Vector3,
    signal: AbortSignal,
  ) => Promise<Float32Array>;
  /** Releases source resources after this reader cancels its pending reads */
  readonly dispose?: () => void;
}

/** Limits supplied to custom openers. Their combined decoded caches must fit maxCacheBytes. */
export interface VolumeReaderLimits {
  readonly maxCells: number;
  readonly maxCacheBytes: number;
  readonly maxRequests: number;
}

/** Existing volume API name for a view using shared Zarr preparation. */
export type ZarrVolumeReader = GridViewReader;

/** Source chunk selected for copying into a dense output grid. */
export interface VolumeChunkSelection {
  readonly key: string;
  readonly coordinates: readonly number[];
  readonly start: Vector3;
  readonly end: Vector3;
  readonly priority: number;
}

/** Array geometry and interpolation footprints used by pure camera selection. */
export type VolumeSelectionSource = Pick<
  VolumeViewSource,
  'dimensions' | 'axes' | 'fixedDimensionIndices'
> & {
  readonly chunks: readonly number[];
  readonly spatialAxisIndices: Vector3;
  readonly chunkSize: Vector3;
  readonly outputColumnRanges: readonly (readonly [number, number])[];
  readonly outputRowRanges: readonly (readonly [number, number])[];
};

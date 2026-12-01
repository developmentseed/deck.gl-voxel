import type { Vector3, VoxelData, VoxelGeometry } from 'deck.gl-voxel';
import type { Array as ZarrArray } from 'zarrita';
import type { VoxelDebugState } from '../diagnostics.js';
import type { MercatorResamplingPlan } from '../projection/mercator-resampling.js';
import type { ZarrStorageOptions } from '../storage/types.js';
import type { Axis } from '../zarr/coordinates.js';

export type { Axis } from '../zarr/coordinates.js';

/** Describes how to place a plain Zarr array in 3D. */
export interface ZarrVolumeLayout {
  /**
   * One label per dimension in the order used by the store. For example, an array shaped
   * [hours, levels, rows, columns] uses ['time', 'z', 'y', 'x']. Include X, Y and Z once each.
   * Use null for extra dimensions selected by a fixed index in {@link ZarrVolumeReaderOptions.fixedDimensionIndices}.
   */
  readonly axes: readonly Axis[];

  /** The starting corner of the grid in XYZ order. This order stays fixed even if axes differ. */
  readonly origin: Vector3;

  /** Cell sizes in XYZ order. A negative size flips an axis. Use local units unless crs is set. */
  readonly spacing: Vector3;

  /**
   * Set to EPSG:4326 for a north-up longitude and latitude grid. X and Y then use degrees.
   * Z uses meters and increases upward. The reader puts the grid on a Web Mercator map.
   * @default Local Cartesian coordinates
   */
  readonly crs?: 'EPSG:4326';
}

/** Selects a Zarr array or a GeoZarr field. */
export interface ZarrVolumeReaderOptions {
  /**
   * Chooses the storage type when the input is a URL.
   * For Icechunk this also chooses which repository snapshot to open.
   * Leave this unset when passing a store that is already open.
   */
  readonly storage?: ZarrStorageOptions;

  /**
   * Path to the array or GeoZarr field inside the store. Use '.' for the root.
   * Omit to select the only discovered field. Multiple fields require an explicit path.
   */
  readonly field?: string;

  /**
   * Grid geometry for plain Zarr. Supply it when GeoZarr metadata doesn't describe the grid.
   */
  readonly layout?: ZarrVolumeLayout;

  /**
   * Path to the resolution level inside the GeoZarr field. Each level is a copy of the
   * same field with a different cell size, like the detail levels of a map tile pyramid.
   * @default The coarsest declared level
   */
  readonly levelPath?: string;

  /** Name of the GeoZarr vertical dimension. Required for GeoZarr. */
  readonly verticalDimension?: string;

  /** Path inside the store to regularly spaced vertical cell centers with declared length units. */
  readonly verticalCoordinates?: string;

  /**
   * Overrides the coordinate's positive attribute.
   * Without that attribute depth defaults to down and other length coordinates default to up.
   */
  readonly verticalPositive?: 'up' | 'down';

  /**
   * Maximum X × Y × Z cell count, checked before loading scalar values
   * Camera reads still allocate a full-sized grid with NaN in unloaded cells
   * The default is an application cap, not a Zarr or GPU limit
   * At the default, each Float32 grid uses 8 MB and a projected read also uses 2 MB of readiness flags
   * Progress and final results allocate new grids, and a previous completed grid may stay displayed
   * Decoded chunks have their own cache budget, so this does not cap total memory use
   * Raising this allows larger grids and increases their memory use
   * @default 2000000
   */
  readonly maxCells?: number;

  /**
   * Fixed indices keyed by zero-based stored dimension number, for example `{ 0: 2 }`
   * selects forecast run 2 on a leading null axis. Every null axis requires an index.
   * Spatial and time axes cannot be selected here.
   * @default {}
   */
  readonly fixedDimensionIndices?: Readonly<Record<number, number>>;

  /** Intercepts every metadata, coordinate, chunk and shard-range request. Preserve the request's Range header and signal. */
  readonly fetch?: (request: Request) => Promise<Response>;

  /**
   * Byte limit for cached decoded chunks
   * Displayed grids and pending decoding are outside this limit
   * @default 67108864
   */
  readonly maxCacheBytes?: number;

  /**
   * Maximum number of chunk reads running at once across this reader's views
   * @default 6
   */
  readonly maxRequests?: number;

  /** Cancels metadata and coordinate reads. Frame reads accept their own signal. */
  readonly signal?: AbortSignal;
}

/** Reads dense frames or camera views from an opened field, including custom derived data. */
export interface VolumeReader {
  /**
   * Grid bounds used to select chunks for the camera
   * Custom readers that only load whole frames can leave this out
   */
  readonly geometry?: VoxelGeometry;

  /** Optional camera read that returns a grid with NaN outside the selected chunks */
  readView?(frameIndex: number, options: VolumeViewOptions): Promise<VoxelData>;

  /** Inspects the latest foreground view. Reading diagnostics never triggers I/O. */
  getDebugState?(): VoxelDebugState | undefined;

  /** Releases owned resources. Pass a read signal to cancel direct whole-frame requests. */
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

/** A volume reader opened from a Zarr array, including one described by GeoZarr conventions. */
export interface ZarrVolumeReader extends VolumeReader {
  /** Selected level path relative to the field, or '.' when the field is an array. */
  readonly levelPath: string;
}

/** Source chunk selected for copying into a dense output grid. */
export interface VolumeChunkSelection {
  readonly key: string;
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

/** Selected array and geometry for direct whole-frame Zarr reads. */
export interface ZarrVolumeFrameSource {
  readonly array: ZarrArray<'float32'>;
  readonly axes: readonly Axis[];
  readonly dimensions: Vector3;
  readonly frameCount: number;
  readonly fixedDimensionIndices: Readonly<Record<number, number>>;
  readonly resampling: MercatorResamplingPlan | undefined;
  readonly layout: ZarrVolumeLayout | undefined;
  readonly noDataValue: number | undefined;
}

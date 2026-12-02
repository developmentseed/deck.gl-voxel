import type { GeoZarrMetadata } from '@developmentseed/geozarr';
import type { Vector3 } from 'deck.gl-voxel';
import type { SourceChunkCache } from '../zarr/chunks.js';
import type { FieldMetadata } from '../zarr/field-metadata.js';

/** Readiness codes stored for each prepared sample. */
export const GridSampleStatus = {
  Unread: 0,
  Valid: 1,
  Missing: 2,
} as const;

/** Native grid indices in XYZ order. End is exclusive. Step selects samples without averaging them. */
export interface GridRegion {
  readonly start: Vector3;
  readonly end: Vector3;
  readonly step?: Vector3;
}

/** Placement for plain Zarr. Origin is the first cell edge and spacing is signed. */
export interface GridPlacement {
  /** XYZ corner in source units. Z is in physical meters and increases upward. */
  readonly origin: Vector3;
  readonly spacing: Vector3;
  /** XY CRS code. Omit for local Cartesian coordinates. No reprojection is performed here. */
  readonly crs?: string;
}

/** Regular vertical cells in positive-up physical meters. Spacing may be negative. */
export interface GridVerticalAxis {
  /** First cell edge. The first center is origin + spacing / 2. */
  readonly origin: number;
  readonly spacing: number;
  readonly count: number;
}

/** Physical vertical sample positions. Native interval bounds are retained when available. */
export interface GridVerticalCoordinates {
  /** Axis has one center per Z index. Columns use the same XYZ order as grid values. */
  readonly layout: 'axis' | 'columns';
  readonly centers: Float64Array;
  /**
   * Regular output cells declared by placement or requested sampling.
   * Retains cell size when only one Z sample is prepared.
   * Native coordinate arrays keep their centers and bounds instead.
   */
  readonly regular?: GridVerticalAxis;
  /** Two positive-up meter endpoints per Z index. Present only for one-dimensional axes. */
  readonly bounds?: Float64Array;
}

/** Renderer-independent scalar samples. Treat all returned arrays as read-only. */
export interface PreparedGrid {
  readonly field: FieldMetadata;
  readonly region: GridRegion;
  /** Fixed indices by stored dimension number. Spatial dimensions are not selected here. */
  readonly selection: Readonly<Record<number, number>>;
  readonly dimensions: Vector3;
  /** Conservative output index bounds that may have changed. End is exclusive. */
  readonly changedRegion: { readonly start: Vector3; readonly end: Vector3 };
  /** Unpacked scalar values with X changing fastest. Missing and unread values are NaN. */
  readonly values: Float32Array;
  /**
   * Codes from {@link GridSampleStatus} for this selected source region.
   * Missing also covers unusable physical coordinates or targets outside their support.
   */
  readonly readiness: Uint8Array;
  /** Affine from integer output column and row to sample centers in the source CRS. */
  readonly horizontal: {
    readonly affine: readonly [number, number, number, number, number, number];
    readonly crs: GeoZarrMetadata['crs'] | undefined;
  };
  readonly vertical: GridVerticalCoordinates;
  /** Interval sampling on a regular output approximates native thickness at that resolution. */
  readonly verticalSampling: 'native' | 'linear' | 'interval';
}

/** Source index bounds to load inside the prepared region. Omitted areas remain unread. */
export interface GridReadRegion {
  readonly start: Vector3;
  readonly end: Vector3;
  /** Added to the request priority for this region. Lower numbers start first. */
  readonly priority?: number;
}

/** Bounded preparation shared by cells and volume. No renderer or display settings are accepted. */
export interface PrepareGridOptions {
  readonly cache: SourceChunkCache;
  readonly region: GridRegion;
  /**
   * Source regions selected by a view. Omit to load every sample in region.
   * Bounds must be inside region. Empty lists produce a fully unread grid.
   * Coordinates still describe the complete prepared region so camera changes do not move it.
   */
  readonly readRegions?: readonly GridReadRegion[];
  /** Required for every time or unassigned dimension. Indices are checked before reading chunks. */
  readonly selection?: Readonly<Record<number, number>>;
  /** Required for plain Zarr. Stored physical Z coordinates take precedence over placement Z. */
  readonly placement?: GridPlacement;
  /**
   * Resamples vertically onto regular cells. Omit to keep native heights and interval bounds.
   * Linear sampling needs neighboring source centers inside region. It never extrapolates.
   * Declared intervals use containment instead of interpolation and retain gaps as missing.
   */
  readonly vertical?: GridVerticalAxis;
  /**
   * Maximum samples in either the selected source grid or the output grid.
   * @default 2000000
   */
  readonly maxCells?: number;
  /**
   * Byte limit for dense sample and coordinate arrays and selected read buffers including one progress snapshot.
   * Native chunk decoding and cache entries and caller-retained snapshots are outside this limit.
   * @default 134217728
   */
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
  /** Forwarded to every source chunk read. Lower numbers start first. @default 0 */
  readonly priority?: number;
  /** Publishes owned snapshots after source chunks complete. Updates are throttled to 50 ms except the last plane. */
  readonly onProgress?: (grid: PreparedGrid) => void;
}

import type { Vector3 } from 'deck.gl-voxel';
import type { ZarrStorageOptions } from '../storage/types.js';
import type { Axis } from '../zarr/coordinates.js';
import type { GridRegion, GridVerticalAxis } from './types.js';

/** Describes how to place a plain Zarr array in 3D. */
export interface ZarrGridLayout {
  /**
   * One label per dimension in the order used by the store. For example, an array shaped
   * [hours, levels, rows, columns] uses ['time', 'z', 'y', 'x']. Include X, Y and Z once each.
   * Use null for extra dimensions selected by a fixed index in {@link ZarrGridReaderOptions.fixedDimensionIndices}.
   */
  readonly axes: readonly Axis[];

  /** The starting corner of the grid in XYZ order. This order stays fixed even if axes differ. */
  readonly origin: Vector3;

  /** Cell sizes in XYZ order. A negative size flips an axis. Use local units unless crs is set. */
  readonly spacing: Vector3;

  /**
   * EPSG:4326 uses longitude and latitude degrees. EPSG:3857 uses projected XY meters.
   * Z always uses positive-up physical meters. Renderer geometry converts map placement to common units.
   * @default Local Cartesian coordinates
   */
  readonly crs?: 'EPSG:4326' | 'EPSG:3857';
}

/** Selects a Zarr array or a GeoZarr field. */
export interface ZarrGridReaderOptions {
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
  readonly layout?: ZarrGridLayout;

  /**
   * Path to the resolution level inside the GeoZarr field. Each level is a copy of the
   * same field with a different cell size, like the detail levels of a map tile pyramid.
   * @default The coarsest declared level
   */
  readonly levelPath?: string;

  /** Name of the vertical dimension when metadata does not identify it. */
  readonly verticalDimension?: string;

  /** Path inside the store to physical vertical coordinates with declared units. */
  readonly verticalCoordinates?: string;

  /**
   * Overrides the coordinate's positive attribute.
   * Without that attribute depth defaults to down and other length coordinates default to up.
   */
  readonly verticalPositive?: 'up' | 'down';

  /**
   * Maximum samples in either the selected native region or the prepared output.
   * Grid copies and source chunks use additional memory. This does not cap total process memory.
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

  /** Bounded native indices to prepare. Omit for the full spatial extent. */
  readonly region?: GridRegion;

  /** Regular physical heights for volume sampling. Cells can omit this to retain native intervals. */
  readonly vertical?: GridVerticalAxis;

  /** Dense preparation budget in bytes. Source chunks have a separate cache budget. @default 134217728 */
  readonly maxBytes?: number;
}

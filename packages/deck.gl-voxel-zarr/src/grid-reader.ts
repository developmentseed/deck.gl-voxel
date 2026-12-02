import type { Vector3 } from 'deck.gl-voxel';
import type { FieldMetadata } from './arrays/array-interpretation.js';
import type { Axis } from './arrays/coordinate-metadata.js';
import { SourceChunkCache } from './chunks/source-chunk-cache.js';
import { readGridGeometry, validateGridSelection } from './grid-preparation/grid-geometry.js';
import type {
  GridRegion,
  GridVerticalAxis,
  PreparedGrid,
  PrepareGridOptions,
} from './grid-preparation/grid-types.js';
import { prepareFieldGrid } from './grid-preparation/prepare-grid.js';
import type { ZarrStorageOptions } from './storage/store-types.js';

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

  /**
   * Nonzero cell sizes in XYZ order. Negative values reverse an
   * axis. XY uses source units and Z uses meters.
   */
  readonly spacing: Vector3;

  /**
   * EPSG:4326 uses longitude and latitude degrees. EPSG:3857 uses projected XY meters.
   * Z always uses positive-up physical meters. Renderer geometry converts map placement to common units.
   * @default Local Cartesian coordinates
   */
  readonly crs?: 'EPSG:4326' | 'EPSG:3857';
}

/** Selects a Zarr array or a supported GeoZarr multiscale group and configures bounded reads. */
export interface ZarrGridReaderOptions {
  /**
   * Chooses the storage type when the input is a URL.
   * For Icechunk this also chooses which repository snapshot to open.
   * Leave this unset when passing a store that is already open.
   */
  readonly storage?: ZarrStorageOptions;

  /**
   * Path to an array or a supported GeoZarr multiscale group. Use '.' for the root.
   * Omit to select the only candidate. Multiple candidates require an explicit path.
   */
  readonly field?: string;

  /**
   * Grid geometry for plain Zarr. Supply it when GeoZarr metadata doesn't describe the grid.
   */
  readonly layout?: ZarrGridLayout;

  /**
   * Path to a resolution array inside the selected GeoZarr multiscale group.
   * Each level represents the same data at a different cell size.
   * @default The coarsest declared level
   */
  readonly levelPath?: string;

  /** Name of the vertical dimension when metadata does not identify it. */
  readonly verticalDimension?: string;

  /** Store-root-relative path to physical vertical coordinates with declared units. */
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

  /**
   * Handles HTTP requests for metadata and coordinates and chunk data.
   * Preserve the request's Range header and cancellation signal.
   */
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

  /** Cancels opening metadata and coordinates. Later grid reads accept their own signal. */
  readonly signal?: AbortSignal;

  /** Bounded native indices to prepare. Omit for the full spatial extent. */
  readonly region?: GridRegion;

  /**
   * Regular physical heights for volume sampling. Cells can omit this to retain native intervals.
   */
  readonly vertical?: GridVerticalAxis;

  /**
   * Dense preparation budget in bytes. Source chunks have a separate cache budget.
   * @default 134217728
   */
  readonly maxBytes?: number;
}

/** Read options that can change without reopening the source. */
export type GridReadOptions = Pick<
  PrepareGridOptions,
  'signal' | 'onProgress' | 'priority' | 'readRegions'
> & {
  /**
   * Overrides fixed non-spatial indices without reopening
   * metadata. Time is supplied by frameIndex.
   */
  readonly selection?: Readonly<Record<number, number>>;
};

/**
 * Owns the selected array metadata and source chunk cache for either render mode.
 * Each read creates its own prepared arrays. Concurrent reads share source chunks only.
 * Disposal cancels pending work and releases the cache without closing the store.
 */
export class GridReader {
  /** Shared decoded chunks. Release them through this reader's dispose method. */
  readonly cache: SourceChunkCache;
  private readonly lifetime = new AbortController();

  constructor(
    readonly field: FieldMetadata,
    readonly dimensions: Vector3,
    readonly frameCount: number,
    readonly options: ZarrGridReaderOptions,
  ) {
    this.dimensions = [...dimensions];
    this.options = {
      ...options,
      ...(options.layout && {
        layout: {
          ...options.layout,
          axes: [...options.layout.axes],
          origin: [...options.layout.origin],
          spacing: [...options.layout.spacing],
        },
      }),
      ...(options.region && {
        region: {
          start: [...options.region.start],
          end: [...options.region.end],
          ...(options.region.step && { step: [...options.region.step] }),
        },
      }),
      ...(options.vertical && { vertical: { ...options.vertical } }),
      ...(options.fixedDimensionIndices && {
        fixedDimensionIndices: { ...options.fixedDimensionIndices },
      }),
    };
    this.cache = new SourceChunkCache({
      maxBytes: options.maxCacheBytes ?? 64 * 1024 * 1024,
      maxRequests: options.maxRequests ?? 6,
    });
  }

  /**
   * Prepares the configured source region for one time index. Returned arrays remain caller-owned.
   */
  async read(frameIndex: number, options: GridReadOptions = {}): Promise<PreparedGrid> {
    this.lifetime.signal.throwIfAborted();
    options.signal?.throwIfAborted();

    return prepareFieldGrid(this.field, this.prepareOptions(frameIndex, options));
  }

  /**
   * Combines fixed indices and time before reading chunks or reusing a prepared grid.
   * @param selection - Overrides fixed indices by stored dimension number. Select time with frameIndex.
   * @throws If time or a fixed index is invalid or this reader has been disposed.
   */
  resolveSelection(
    frameIndex: number,
    selection: Readonly<Record<number, number>> = {},
  ): Readonly<Record<number, number>> {
    this.lifetime.signal.throwIfAborted();

    if (!Number.isSafeInteger(frameIndex) || frameIndex < 0 || frameIndex >= this.frameCount) {
      throw new Error('Time index is outside the Zarr field.');
    }

    const time = this.field.dimensions.findIndex((dimension) => dimension.role === 'time');

    if (time !== -1 && Object.hasOwn(selection, time)) {
      throw new Error('Select time with frameIndex rather than selection.');
    }

    const resolved = {
      ...this.options.fixedDimensionIndices,
      ...selection,
      ...(time !== -1 && { [time]: frameIndex }),
    };

    validateGridSelection(this.field, resolved);

    return resolved;
  }

  /**
   * Reads physical coordinates for the configured region and time index.
   * Uses the shared source cache without allocating scalar grids or reading scalar chunks.
   * The returned coordinate arrays belong to the caller.
   * @throws If the time index is outside the field or the coordinates are unsupported.
   */
  async describe(frameIndex = 0, signal?: AbortSignal) {
    return readGridGeometry(this.field, this.prepareOptions(frameIndex, signal ? { signal } : {}));
  }

  private prepareOptions(frameIndex: number, options: GridReadOptions): PrepareGridOptions {
    return {
      ...options,
      cache: this.cache,
      region: this.options.region ?? { start: [0, 0, 0], end: this.dimensions },
      selection: this.resolveSelection(frameIndex, options.selection),
      ...(this.options.layout && { placement: this.options.layout }),
      ...(this.options.vertical && { vertical: this.options.vertical }),
      ...(this.options.maxCells !== undefined && { maxCells: this.options.maxCells }),
      ...(this.options.maxBytes !== undefined && { maxBytes: this.options.maxBytes }),
      signal: options.signal
        ? AbortSignal.any([options.signal, this.lifetime.signal])
        : this.lifetime.signal,
    };
  }

  /** Cancels only this source's requests. Repeated disposal is safe. */
  dispose(): void {
    this.lifetime.abort(new Error('The Zarr grid reader has been disposed.'));
    this.cache.dispose();
  }
}

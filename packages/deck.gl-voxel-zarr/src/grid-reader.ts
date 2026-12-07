import type { Vector3 } from '@developmentseed/deck.gl-voxel';
import type { FieldMetadata, FieldMetadataOptions } from './arrays/array-interpretation.js';
import { readFieldLevels } from './arrays/array-levels.js';
import type { Axis } from './arrays/coordinate-metadata.js';
import { SourceChunkCache } from './chunks/source-chunk-cache.js';
import {
  getGridDimensions,
  readGridGeometry,
  validateGridSelection,
} from './grid-preparation/grid-geometry.js';
import type {
  GridRegion,
  GridVerticalAxis,
  PreparedGrid,
  PrepareGridOptions,
} from './grid-preparation/grid-types.js';
import { prepareFieldGrid } from './grid-preparation/prepare-grid.js';
import type { ZarrStorageOptions } from './storage/store-types.js';

/**
 * Keep up to 64 MiB of decoded source chunks per reader by default. This budget
 * excludes prepared grids and pending decoding and GPU resources. It is an
 * application default and callers can choose a different maxCacheBytes value.
 */
export const DEFAULT_MAX_CACHE_BYTES = 64 * 1024 * 1024;

/**
 * Start at most six source chunk loads at once by default. This small batch
 * limits simultaneous decoding and requests while allowing network overlap.
 * It is a tuning choice rather than a server or Zarr requirement.
 */
export const DEFAULT_MAX_REQUESTS = 6;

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

/** Selects a Zarr array or a supported GeoZarr multiscale group and configures reads of selected regions. */
export interface ZarrGridReaderOptions {
  /**
   * Selects resolution and a smaller source region for camera reads.
   * Explicit regions constrain navigation. A levelPath keeps that stored resolution.
   * Navigation bounds are initialized from frame zero. Supply a shared vertical
   * output axis when physical heights change between frames.
   * @default false
   */
  readonly adaptive?: boolean;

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
   * Byte limit for cached decoded chunks. Zero disables the chunk cache.
   * A chunk larger than this budget can still be read but is not saved in the cache.
   * Displayed grids and pending decoding are outside this limit.
   * @default 67108864
   */
  readonly maxCacheBytes?: number;

  /**
   * Maximum number of chunk reads running at once across this reader's views.
   * @default 6
   */
  readonly maxRequests?: number;

  /** Cancels opening metadata and coordinates. Later grid reads accept their own signal. */
  readonly signal?: AbortSignal;

  /**
   * Native indices to prepare in the selected resolution. Omit for its full extent.
   * Adaptive reads keep this region as their navigation extent.
   */
  readonly region?: GridRegion;

  /**
   * Two positive-up meter endpoints per native Z cell when the store has no physical coordinate array.
   * Supports unequal intervals for plain Zarr and GeoZarr. Regular output sampling is set with vertical.
   */
  readonly verticalBounds?: readonly (readonly [number, number])[];

  /**
   * Regular physical heights for volume sampling. Cells can omit this to keep native intervals.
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
   * Native indices in the selected resolution. Omit to use the configured region
   * or the full extent of that resolution when no region is configured.
   */
  readonly region?: GridRegion;

  /** Index in {@link GridReader.getLevels}. Omit to use the array selected during opening. */
  readonly levelIndex?: number;

  /**
   * Changes fixed indices for dimensions other than X/Y/Z without reopening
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
  private levels: Promise<readonly FieldMetadata[]> | undefined;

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
      ...(options.verticalBounds && {
        verticalBounds: options.verticalBounds.map((pair) => [pair[0], pair[1]]),
      }),
      ...(options.fixedDimensionIndices && {
        fixedDimensionIndices: { ...options.fixedDimensionIndices },
      }),
    };
    this.cache = new SourceChunkCache({
      maxBytes: options.maxCacheBytes ?? DEFAULT_MAX_CACHE_BYTES,
      maxRequests: options.maxRequests ?? DEFAULT_MAX_REQUESTS,
    });
  }

  /**
   * Prepares the configured source region for one time index. Returned arrays remain caller-owned.
   */
  async read(frameIndex: number, options: GridReadOptions = {}): Promise<PreparedGrid> {
    this.lifetime.signal.throwIfAborted();
    options.signal?.throwIfAborted();

    const field = await this.readField(options.levelIndex, options.signal);

    return prepareFieldGrid(field, this.prepareOptions(field, frameIndex, options));
  }

  /**
   * Opens declared resolution metadata from finest to coarsest without reading scalar chunks.
   * Treat the shared metadata as read-only. Cancelling stops this caller's wait.
   * Disposing the source also cancels shared metadata reads.
   * A configured levelPath restricts this list to that resolution.
   */
  async getLevels(signal?: AbortSignal): Promise<readonly FieldMetadata[]> {
    this.lifetime.signal.throwIfAborted();
    signal?.throwIfAborted();

    this.levels ??= readFieldLevels(this.field, {
      ...fieldMetadataOptions(this.options),
      signal: this.lifetime.signal,
    }).catch((error: unknown) => {
      this.levels = undefined;
      throw error;
    });

    // Cache the shared opening promise so overlapping views open each resolution
    // only once. A failed open clears it above so a later read can retry.
    const pending = this.levels;

    if (!signal) {
      return pending;
    }

    // Cancelling one view must not cancel metadata needed by another view of this source.
    return new Promise((resolve, reject) => {
      const abort = (): void => {
        signal.removeEventListener('abort', abort);
        reject(signal.reason);
      };

      signal.addEventListener('abort', abort, { once: true });
      pending.then(
        (levels) => {
          signal.removeEventListener('abort', abort);
          resolve(levels);
        },
        (error: unknown) => {
          signal.removeEventListener('abort', abort);
          reject(error);
        },
      );

      if (signal.aborted) {
        abort();
      }
    });
  }

  private async readField(levelIndex?: number, signal?: AbortSignal): Promise<FieldMetadata> {
    if (levelIndex === undefined) {
      return this.field;
    }

    const field = (await this.getLevels(signal))[levelIndex];

    if (!Number.isSafeInteger(levelIndex) || !field) {
      throw new Error('Resolution index is outside the field levels.');
    }

    return field;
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
   * Set useOutputVertical for navigation bounds when an explicit vertical grid is configured.
   * This skips per-column height reads. Shared axes and stored intervals are still read.
   * Sample preparation always uses source heights.
   * @throws If the time index is outside the field or the coordinates are unsupported.
   */
  async describe(
    frameIndex = 0,
    signal?: AbortSignal,
    options: Pick<GridReadOptions, 'region' | 'levelIndex'> & {
      readonly useOutputVertical?: boolean;
    } = {},
  ) {
    const field = await this.readField(options.levelIndex, signal);

    return readGridGeometry(
      field,
      this.prepareOptions(field, frameIndex, { ...options, ...(signal && { signal }) }),
      options.useOutputVertical,
    );
  }

  private prepareOptions(
    field: FieldMetadata,
    frameIndex: number,
    options: GridReadOptions,
  ): PrepareGridOptions {
    // Region indices belong to the chosen resolution. Its full dimensions can
    // differ from the array opened initially so derive the default from field.
    return {
      ...options,
      cache: this.cache,
      region: options.region ??
        this.options.region ?? { start: [0, 0, 0], end: getGridDimensions(field) },
      selection: this.resolveSelection(frameIndex, options.selection),
      ...(this.options.layout && { placement: this.options.layout }),
      ...(this.options.vertical && { vertical: this.options.vertical }),
      ...(this.options.verticalBounds && { verticalBounds: this.options.verticalBounds }),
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
    this.levels = undefined;
  }
}

/** Keeps coordinate overrides identical when opening the first array and its other resolutions. */
export function fieldMetadataOptions(options: ZarrGridReaderOptions): FieldMetadataOptions {
  return {
    ...(options.layout && { axes: options.layout.axes }),
    ...(options.levelPath !== undefined && { levelPath: options.levelPath }),
    ...(options.verticalDimension && { verticalDimension: options.verticalDimension }),
    ...(options.verticalCoordinates && {
      verticalCoordinates: `/${options.verticalCoordinates.replace(/^\/+/, '')}`,
    }),
    ...(options.verticalPositive && { verticalPositive: options.verticalPositive }),
    ...(options.verticalBounds && { verticalBounds: options.verticalBounds }),
  };
}

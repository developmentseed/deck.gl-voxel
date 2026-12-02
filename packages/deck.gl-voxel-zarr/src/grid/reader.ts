import type { Vector3 } from 'deck.gl-voxel';
import { SourceChunkCache } from '../zarr/chunks.js';
import type { FieldMetadata } from '../zarr/field-metadata.js';
import { readGridGeometry } from './geometry.js';
import { prepareFieldGrid } from './prepare.js';
import type { ZarrGridReaderOptions } from './source-options.js';
import type { PreparedGrid, PrepareGridOptions } from './types.js';

/** Per-view requests keep selection and cancellation separate from the opened source. */
export type GridReadOptions = Pick<
  PrepareGridOptions,
  'signal' | 'onProgress' | 'priority' | 'readRegions'
> & {
  /** Overrides fixed non-spatial indices without reopening metadata. Time is supplied by frameIndex. */
  readonly selection?: Readonly<Record<number, number>>;
};

/**
 * Owns one interpreted field and its native source cache for either renderer.
 * Each read creates independent prepared arrays. Concurrent readers share native chunks only.
 * Disposing this reader cancels its pending work and releases its cache without closing the store.
 */
export class GridReader {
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

  /** Prepares the configured source region for one time index. Returned arrays remain caller-owned. */
  async read(frameIndex: number, options: GridReadOptions = {}): Promise<PreparedGrid> {
    this.lifetime.signal.throwIfAborted();
    options.signal?.throwIfAborted();

    if (!Number.isSafeInteger(frameIndex) || frameIndex < 0 || frameIndex >= this.frameCount) {
      return Promise.reject(new Error('Time index is outside the Zarr field.'));
    }

    const time = this.field.dimensions.findIndex((dimension) => dimension.role === 'time');

    if (time !== -1 && options.selection?.[time] !== undefined) {
      return Promise.reject(new Error('Select time with frameIndex rather than selection.'));
    }

    return prepareFieldGrid(this.field, this.prepareOptions(frameIndex, options));
  }

  /** Reads coordinates without allocating scalar grids or loading scalar chunks. */
  describe(frameIndex = 0, signal?: AbortSignal) {
    return readGridGeometry(this.field, this.prepareOptions(frameIndex, signal ? { signal } : {}));
  }

  private prepareOptions(frameIndex: number, options: GridReadOptions): PrepareGridOptions {
    const time = this.field.dimensions.findIndex((dimension) => dimension.role === 'time');

    return {
      ...options,
      cache: this.cache,
      region: this.options.region ?? { start: [0, 0, 0], end: this.dimensions },
      selection: {
        ...this.options.fixedDimensionIndices,
        ...options.selection,
        ...(time !== -1 && { [time]: frameIndex }),
      },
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

import {
  type BigintDataType,
  type Chunk,
  defineArrayExtension,
  type NumberDataType,
  type Readable,
  type Array as ZarrArray,
} from 'zarrita';
import { ChunkCache } from '../cache/chunk-cache.js';

type NumericDataType = NumberDataType | BigintDataType;

/** Decoded numeric chunk access. Custom readers may omit Zarr store identity and array shape. */
export type ChunkSource = Pick<ZarrArray<NumericDataType>, 'chunks' | 'getChunk'> &
  Partial<Pick<ZarrArray<NumericDataType>, 'store' | 'path' | 'shape'>>;

/** Limits retained decoded bytes and concurrent native chunk reads. */
export interface SourceChunkCacheOptions {
  /** Byte budget for retained chunk entries. It does not cap total source memory. */
  readonly maxBytes: number;
  /**
   * Maximum concurrent loads across all arrays using this cache.
   * @default 6
   */
  readonly maxRequests?: number;
}

/**
 * Shares decoded numeric chunks across arrays and overlapping reads.
 * Zarr keys include the opened store identity and array path and stored chunk coordinates.
 * Custom sources without store metadata are identified by their object identity.
 * Keep one cache for an opened source and dispose it when that source is released.
 * Open a new source when mutable data changes. Cached chunks must be treated as read-only.
 * Each retained entry counts its data bytes. Views into larger buffers are copied before retention.
 * Open array metadata and pending work and prepared grids use separate memory.
 */
export class SourceChunkCache {
  private readonly lifetime = new AbortController();
  private readonly arrayIdsByStore = new WeakMap<Readable, Map<string, number>>();
  private readonly arrayIds = new WeakMap<ChunkSource, number>();
  private readonly arraysById = new Map<number, ChunkSource>();
  private nextArrayId = 0;
  private readonly cache: ChunkCache<string, Chunk<NumericDataType>>;

  constructor(options: SourceChunkCacheOptions) {
    this.cache = new ChunkCache({
      ...options,
      load: async (key, signal) => {
        const separator = key.indexOf(':');
        const array = this.arraysById.get(Number(key.slice(0, separator)));
        if (!array) {
          throw new Error('The source chunk cache has been disposed.');
        }
        const coordinates = key
          .slice(separator + 1)
          .split(',')
          .filter(Boolean)
          .map(Number);
        const chunk = await array.getChunk(coordinates, { signal });
        signal.throwIfAborted();
        // Some codecs return a view into a larger allocation. Retain only this chunk's bytes.
        return chunk.data.byteLength === chunk.data.buffer.byteLength
          ? chunk
          : { ...chunk, data: chunk.data.slice() };
      },
      byteLength: (chunk) => chunk.data.byteLength,
    });
  }

  /** Sum of retained chunk data byte lengths. Reading this does not change eviction order. */
  get byteLength(): number {
    return this.cache.byteLength;
  }

  /** Whether a native chunk is retained without starting a read or changing eviction order. */
  has(array: ChunkSource, coordinates: readonly number[]): boolean {
    return this.cache.has(this.getChunkKey(array, coordinates));
  }

  /** Observes a native chunk without starting I/O or changing its priority. */
  getStatus(array: ChunkSource, coordinates: readonly number[]) {
    return this.cache.getStatus(this.getChunkKey(array, coordinates));
  }

  /**
   * Reads stored chunk coordinates in array dimension order through Zarrita.
   * Lower priority numbers start first. A new subscriber can promote a queued shared read.
   * Cancelling one caller leaves the native read running while another caller still needs it.
   * @throws If coordinates are invalid or the cache is disposed or reading fails.
   */
  async read(
    array: ChunkSource,
    coordinates: readonly number[],
    signal?: AbortSignal,
    priority = 0,
  ): Promise<Chunk<NumericDataType>> {
    this.lifetime.signal.throwIfAborted();
    signal?.throwIfAborted();
    if (
      coordinates.length !== array.chunks.length ||
      coordinates.some(
        (coordinate, index) =>
          !Number.isSafeInteger(coordinate) ||
          coordinate < 0 ||
          (array.shape !== undefined &&
            coordinate >= Math.ceil((array.shape[index] ?? 0) / (array.chunks[index] ?? 1))),
      )
    ) {
      throw new Error('Chunk coordinates must match the array rank and lie inside its chunk grid.');
    }
    return this.cache.read(
      this.getChunkKey(array, coordinates),
      signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal,
      priority,
    );
  }

  /**
   * Routes Zarrita get and getChunk calls through this cache while preserving native array types.
   * Apply per read when priority differs. Wrapped arrays share the underlying cache entries.
   */
  readonly wrapArray = defineArrayExtension(
    (array, options: { readonly priority?: number } = {}) => {
      if (!(array.is('number') || array.is('bigint'))) {
        throw new Error(`Expected numeric chunk data at ${array.path}.`);
      }
      this.getArrayId(array);
      return {
        getChunk: (coordinates: number[], request?: { signal?: AbortSignal }) =>
          this.read(array, coordinates, request?.signal, options.priority),
      };
    },
  );

  /** Rejects pending callers and drops retained chunks. Open array metadata remains reusable. */
  clear(): void {
    this.cache.clear();
  }

  /** Cancels subscribers and native reads and releases retained chunks and array handles. */
  dispose(): void {
    this.lifetime.abort(new Error('The source chunk cache has been disposed.'));
    this.cache.clear();
    this.arraysById.clear();
  }

  private getChunkKey(array: ChunkSource, coordinates: readonly number[]): string {
    return `${this.getArrayId(array)}:${coordinates.join(',')}`;
  }

  private getArrayId(array: ChunkSource): number {
    this.lifetime.signal.throwIfAborted();
    let id = this.arrayIds.get(array);
    if (id !== undefined) {
      return id;
    }
    let paths: Map<string, number> | undefined;
    if (array.store !== undefined && array.path !== undefined) {
      paths = this.arrayIdsByStore.get(array.store);
      if (!paths) {
        paths = new Map();
        this.arrayIdsByStore.set(array.store, paths);
      }
      id = paths.get(array.path);
    }
    if (id === undefined) {
      id = this.nextArrayId++;
      this.arraysById.set(id, array);
      if (array.path !== undefined) {
        paths?.set(array.path, id);
      }
    }
    this.arrayIds.set(array, id);
    return id;
  }
}

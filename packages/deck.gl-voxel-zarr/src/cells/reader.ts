import type { Viewport } from '@deck.gl/core';
import { Matrix4 } from '@math.gl/core';
import { lngLatToWorld } from '@math.gl/web-mercator';
import {
  type CellClipBounds,
  type CellMesh,
  getCellMeshBounds,
  prepareCellMesh,
  type Vector3,
  type VoxelGeometry,
} from 'deck.gl-voxel';
import {
  type AsyncReadable,
  type Chunk,
  type DataType,
  defineArrayExtension,
  get,
  open,
  root,
  slice,
  type Array as ZarrArray,
} from 'zarrita';
import { ChunkCache } from '../cache/chunk-cache.js';
import type { VoxelDebugChunk, VoxelDebugState } from '../diagnostics.js';
import { readCellTileGrid } from './read-tile.js';
import { getCellTileBounds, selectCellTiles } from './selection.js';
import type {
  CellField,
  CellReaderStats,
  CellTile,
  CellTileSelection,
  ZarrCellReaderOptions,
} from './types.js';

interface PendingTileLoad {
  controller: AbortController;
  key: string;
}

interface DebugMeshBoundsCache {
  readonly exaggeration: number;
  readonly clipBounds: CellClipBounds | undefined;
  readonly ranges: Map<string, CellTile['bounds']>;
}

/** Returns each backing allocation once, including native arrays shared between scalar levels. */
function getMeshBuffers(mesh: CellMesh): ReadonlySet<ArrayBufferLike> {
  const buffers = new Set<ArrayBufferLike>([
    mesh.instances.buffer,
    mesh.grid.values.buffer,
    mesh.grid.validity.buffer,
    mesh.grid.ground.buffer,
    mesh.grid.elevationScales.buffer,
  ]);
  if (mesh.grid.valueIndices) {
    buffers.add(mesh.grid.valueIndices.buffer);
  }
  return buffers;
}

/**
 * Owns GeoZarr metadata, native masks, overview selection, bounded reads, retained meshes and refinement.
 * Lexicographically first selected field with a valid physical cell owns overlaps, before filtering.
 * Call dispose to cancel reads and release retained CPU data. Layers own their GPU resources.
 */
export class CellReader {
  private readonly lifetime = new AbortController();
  private readonly arrayOpenPromises = new Map<string, Promise<ZarrArray<DataType>>>();
  private readonly openedArrays = new Map<string, ZarrArray<DataType>>();
  private readonly chunkQueries = new Map<
    string,
    { array: ZarrArray<DataType>; coords: number[] }
  >();
  private readonly chunks: ChunkCache<string, Chunk<DataType>>;
  private readonly meshCache = new Map<string, CellTile>();
  private readonly meshBufferRefs = new Map<ArrayBufferLike, number>();
  private readonly unclippedDebugBounds = new WeakMap<CellMesh, DebugMeshBoundsCache>();
  private readonly clippedDebugBounds = new WeakMap<CellMesh, DebugMeshBoundsCache>();
  private readonly displayed = new Map<string, CellTile>();
  private readonly pending = new Map<string, PendingTileLoad>();
  private selections = new Map<string, CellTileSelection>();
  private readonly levelIndexHistory = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  private readonly failures = new Map<
    string,
    { count: number; retryAt: number; message: string }
  >();
  private meshBytes = 0;
  private preparedMeshCount = 0;
  private preparationMs = 0;
  private meshCacheHits = 0;
  private viewport: Viewport | undefined;
  private exaggeration = 1;
  private selectedFields = new Set<string>();
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private frameRequest: number | undefined;
  private pumpQueued = false;
  private paused = false;
  private readonly cacheArray;

  /**
   * Constructs an opened reader after cell-field metadata has been validated.
   * Use the cell opener for URL or readable-store inputs.
   * @param storeLifetime - Store-wrapper lifetime transferred from opening and aborted on disposal.
   * @param readBatch - Shared batch controller replaced after pause so resumed reads use a fresh signal.
   * @internal
   */
  constructor(
    private readonly store: AsyncReadable,
    readonly fields: readonly CellField[],
    private readonly options: ZarrCellReaderOptions,
    private readonly storeLifetime: AbortController,
    private readonly readBatch: { controller: AbortController },
  ) {
    this.chunks = new ChunkCache({
      maxBytes: options.maxCacheBytes ?? 192 * 1048576,
      maxRequests: options.maxRequests ?? 6,
      load: async (key, signal) => {
        const query = this.chunkQueries.get(key);
        if (!query) {
          throw new Error('Unknown GeoZarr chunk key.');
        }
        return query.array.getChunk(query.coords, { signal });
      },
      byteLength: (chunk) => (ArrayBuffer.isView(chunk.data) ? chunk.data.byteLength : 0),
    });
    this.cacheArray = defineArrayExtension((array) => ({
      getChunk: (coords: number[], request?: { signal?: AbortSignal }) => {
        const signal = request?.signal ?? this.lifetime.signal;
        signal.throwIfAborted();
        const key = `${array.path}:${coords.join(',')}`;
        this.chunkQueries.set(key, { array, coords });
        return this.chunks.read(key, signal);
      },
    }));
    this.selectedFields = new Set(fields.map((field) => field.path));
    options.signal?.addEventListener('abort', () => this.dispose(), {
      once: true,
      signal: this.lifetime.signal,
    });
  }

  /** Returns displayed tiles, including useful older values while a replacement is pending. */
  getTiles(): readonly CellTile[] {
    return [...this.displayed.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }
  /**
   * Captures the displayed grids for a batch of ground lookups without starting reads.
   * The returned function takes longitude and latitude in degrees and returns physical meters,
   * or undefined outside loaded grids. It uses the first finite ground value in field-path order.
   * Later refinement or field selection does not change this snapshot.
   * Release the sampler after its batch so its referenced grids can be freed.
   */
  createGroundSampler(): (longitude: number, latitude: number) => number | undefined {
    const grids = this.getTiles().map((tile) => tile.mesh.grid);
    return (longitude, latitude) => {
      const point = lngLatToWorld([longitude, latitude]);
      for (const grid of grids) {
        const x = Math.floor(((point[0] ?? 0) - grid.origin[0]) / grid.spacing[0]),
          y = Math.floor(((point[1] ?? 0) - grid.origin[1]) / grid.spacing[1]);
        if (x >= 0 && y >= 0 && x < grid.dimensions[0] && y < grid.dimensions[1]) {
          const ground = grid.ground[x + grid.dimensions[0] * y];
          if (ground !== undefined && Number.isFinite(ground)) {
            return ground;
          }
        }
      }
      return undefined;
    };
  }
  /** Subscribes to batched progress. The returned function removes the listener. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  /** Current retained CPU usage and preparation totals, excluding in-flight decoding and GPU copies. */
  getStats(): CellReaderStats {
    return {
      activeTileLoads: this.pending.size,
      pendingTileCount: this.paused
        ? 0
        : [...this.selections.values()].filter(
            (selection) =>
              !this.displayed.has(selection.id) ||
              this.displayed.get(selection.id)?.levelIndex !== selection.levelIndex,
          ).length,
      cacheBytes: this.chunks.byteLength,
      meshBytes: this.meshBytes,
      preparedMeshCount: this.preparedMeshCount,
      preparationMs: this.preparationMs,
      meshCacheHits: this.meshCacheHits,
      errors: [...this.failures.values()].map((e) => e.message),
      meshBudgetExceeded: this.meshBytes > (this.options.maxMeshBytes ?? 256 * 1048576),
    };
  }

  /**
   * Cancels reads and retries while retaining decoded chunks, meshes and known array metadata.
   * Resuming reopens array readers and loads the latest view.
   */
  setPaused(paused: boolean): void {
    if (this.lifetime.signal.aborted || paused === this.paused) {
      return;
    }
    this.paused = paused;
    if (paused) {
      for (const pending of this.pending.values()) {
        pending.controller.abort();
      }
      this.pending.clear();
      this.readBatch.controller.abort();
      this.arrayOpenPromises.clear();
      if (this.retryTimer) {
        clearTimeout(this.retryTimer);
        this.retryTimer = undefined;
      }
    } else {
      this.readBatch.controller = new AbortController();
      this.pump();
    }
    this.notify();
  }

  /**
   * Updates visible tiles using common-space bounds and the current camera.
   * Detail selection checks near and distant parts of pitched footprints, using both horizontal cell edges.
   * Useful intermediate loads may finish while the camera moves. Off-screen loads are cancelled.
   */
  updateView(
    viewport: Viewport,
    exaggeration: number,
    fields: ReadonlySet<string> = this.selectedFields,
  ): void {
    if (this.lifetime.signal.aborted) {
      return;
    }
    if (!Number.isFinite(exaggeration) || exaggeration <= 0) {
      throw new Error('Display exaggeration must be finite and positive.');
    }
    const changedFields =
      fields.size !== this.selectedFields.size ||
      [...fields].some((field) => !this.selectedFields.has(field));
    if (changedFields) {
      for (const pendingLoad of this.pending.values()) {
        pendingLoad.controller.abort();
      }
      this.pending.clear();
      this.meshCache.clear();
      this.meshBufferRefs.clear();
      this.meshBytes = 0;
      this.displayed.clear();
      this.failures.clear();
    }
    this.viewport = viewport;
    if (exaggeration !== this.exaggeration) {
      for (const [key, tile] of this.meshCache) {
        this.meshCache.set(key, { ...tile, bounds: getCellMeshBounds(tile.mesh, exaggeration) });
      }
      for (const [id, tile] of this.displayed) {
        this.displayed.set(
          id,
          this.meshCache.get(`${id}@${tile.levelIndex}`) ?? {
            ...tile,
            bounds: getCellMeshBounds(tile.mesh, exaggeration),
          },
        );
      }
    }
    this.exaggeration = exaggeration;
    this.selectedFields = new Set(fields);
    const next = selectCellTiles(
      this.fields,
      fields,
      viewport,
      exaggeration,
      this.levelIndexHistory,
    );
    for (const [id, selection] of next) {
      this.levelIndexHistory.set(id, selection.levelIndex);
    }
    this.selections = next;
    for (const [id, tile] of this.displayed) {
      if (!next.has(id)) {
        this.displayed.delete(id);
      } else {
        this.touch(tile);
      }
    }
    for (const [id, pendingLoad] of this.pending) {
      if (!next.has(id)) {
        pendingLoad.controller.abort();
        this.pending.delete(id);
      }
    }
    this.pump();
    // Cached replacements must be pinned before trimming meshes released by the previous view.
    this.evict();
    this.notify();
  }

  private pump(): void {
    if (this.lifetime.signal.aborted || this.paused) {
      return;
    }
    for (const selection of [...this.selections.values()].sort((a, b) => a.priority - b.priority)) {
      const existing = this.displayed.get(selection.id);
      if (this.pending.has(selection.id) || existing?.levelIndex === selection.levelIndex) {
        continue;
      }
      const desired = this.meshCache.get(`${selection.id}@${selection.levelIndex}`);
      if (desired) {
        this.meshCacheHits++;
        this.displayed.set(selection.id, desired);
        this.touch(desired);
        this.notify();
        continue;
      }
      const levelIndex = existing
        ? selection.levelIndex
        : Math.min(selection.levelIndex + 2, selection.field.metadata.levels.length - 1);
      const key = `${selection.id}@${levelIndex}`;
      const cached = this.meshCache.get(key);
      if (cached) {
        this.meshCacheHits++;
        this.displayed.set(selection.id, cached);
        this.touch(cached);
        this.notify();
        if (!this.pumpQueued) {
          this.pumpQueued = true;
          queueMicrotask(() => {
            this.pumpQueued = false;
            this.pump();
          });
        }
        continue;
      }
      if (this.pending.size >= 3) {
        continue;
      }
      const failure = this.failures.get(key);
      if (failure && failure.retryAt > Date.now()) {
        continue;
      }
      const controller = new AbortController();
      const pendingLoad = { controller, key };
      this.pending.set(selection.id, pendingLoad);
      void this.loadTile(selection, levelIndex, controller.signal)
        .then((tile) => {
          if (controller.signal.aborted || !this.selections.has(selection.id)) {
            return;
          }
          this.failures.delete(key);
          const previous = this.meshCache.get(key);
          if (previous) {
            this.releaseMesh(previous.mesh);
          }
          this.meshCache.set(key, tile);
          this.retainMesh(tile.mesh);
          this.displayed.set(selection.id, tile);
          this.evict();
        })
        .catch((error: unknown) => {
          if (!controller.signal.aborted) {
            const count = (this.failures.get(key)?.count ?? 0) + 1;
            this.failures.set(key, {
              count,
              retryAt: Date.now() + Math.min(30_000, 1000 * 2 ** count),
              message: error instanceof Error ? error.message : String(error),
            });
          }
        })
        .finally(() => {
          if (this.pending.get(selection.id) === pendingLoad) {
            this.pending.delete(selection.id);
          }
          this.pump();
          this.notify();
        });
    }
    if (!this.retryTimer) {
      const retryAt = Math.min(
        ...[...this.failures]
          .filter(
            ([key, failure]) =>
              failure.retryAt > Date.now() && this.selections.has(key.split('@')[0] ?? ''),
          )
          .map(([, failure]) => failure.retryAt),
      );
      if (Number.isFinite(retryAt)) {
        this.retryTimer = setTimeout(
          () => {
            this.retryTimer = undefined;
            this.pump();
          },
          Math.max(1, retryAt - Date.now()),
        );
      }
    }
  }

  private async getArray(path: string): Promise<ZarrArray<DataType>> {
    let pending = this.arrayOpenPromises.get(path);
    if (!pending) {
      pending = open.v3(root(this.store).resolve(`/${path}`), { kind: 'array' }).then((array) => {
        this.openedArrays.set(path, array);
        return this.cacheArray(array);
      });
      this.arrayOpenPromises.set(path, pending);
    }
    return pending;
  }

  private async readRegion(
    path: string,
    indexRanges: readonly (readonly [number, number])[],
    signal: AbortSignal,
  ) {
    const array = await this.getArray(path);
    signal.throwIfAborted();
    if (array.dimensionNames?.join(',') !== (indexRanges.length === 3 ? 'z,y,x' : 'y,x')) {
      throw new Error(`Expected named ZYX scalars and YX ground coordinates: ${path}`);
    }
    if (!(array.is('float32') || array.is('uint8'))) {
      throw new Error(`Unsupported cell array ${path}`);
    }
    return get(
      array,
      indexRanges.map(([a, b]) => slice(a, b)),
      { signal },
    );
  }

  private async loadTile(
    selection: CellTileSelection,
    levelIndex: number,
    signal: AbortSignal,
  ): Promise<CellTile> {
    const previous = this.displayed.get(selection.id)?.mesh.grid;
    const reusableCoverage = previous?.validityIsBitPacked
      ? {
          validity: previous.validity,
          ground: previous.ground,
          elevationScales: previous.elevationScales,
        }
      : undefined;
    const grid = await readCellTileGrid(
      selection,
      levelIndex,
      (path, indexRanges, signal) => this.readRegion(path, indexRanges, signal),
      this.fields,
      this.selectedFields,
      signal,
      reusableCoverage,
    );
    const before = performance.now();
    const mesh = await prepareCellMesh(
      grid,
      this.options.binCount,
      this.options.valueRange,
      signal,
    );
    this.preparedMeshCount++;
    this.preparationMs += performance.now() - before;
    return {
      id: selection.id,
      field: selection.field,
      columnOffset: selection.columnOffset,
      rowOffset: selection.rowOffset,
      levelIndex,
      mesh,
      bounds: getCellMeshBounds(mesh, this.exaggeration),
    };
  }

  private touch(tile: CellTile): void {
    const key = `${tile.id}@${tile.levelIndex}`;
    this.meshCache.delete(key);
    this.meshCache.set(key, tile);
  }

  private retainMesh(mesh: CellMesh): void {
    for (const buffer of getMeshBuffers(mesh)) {
      const references = this.meshBufferRefs.get(buffer) ?? 0;
      if (references === 0) {
        this.meshBytes += buffer.byteLength;
      }
      this.meshBufferRefs.set(buffer, references + 1);
    }
  }

  private releaseMesh(mesh: CellMesh): void {
    for (const buffer of getMeshBuffers(mesh)) {
      const references = this.meshBufferRefs.get(buffer);
      if (references === undefined) {
        throw new Error('Cannot release an unretained mesh buffer.');
      }
      if (references === 1) {
        this.meshBufferRefs.delete(buffer);
        this.meshBytes -= buffer.byteLength;
      } else {
        this.meshBufferRefs.set(buffer, references - 1);
      }
    }
  }

  private evict(): void {
    const limit = this.options.maxMeshBytes ?? 256 * 1048576;
    for (const [key, tile] of this.meshCache) {
      if (this.meshBytes <= limit) {
        break;
      }
      if (this.displayed.get(tile.id) !== tile) {
        this.meshCache.delete(key);
        this.releaseMesh(tile.mesh);
      }
    }
  }
  private notify(): void {
    if (this.frameRequest !== undefined || this.lifetime.signal.aborted) {
      return;
    }
    this.frameRequest = requestAnimationFrame(() => {
      this.frameRequest = undefined;
      for (const listener of this.listeners) {
        listener();
      }
    });
  }

  /**
   * Caches displayed common-space bounds for immutable meshes without retaining evicted meshes.
   * @param zRange - Half-open native Z index range; omit to cover the entire mesh.
   * @param clipBounds - Kept common X/Y and physical-meter Z bounds applied before exaggeration.
   */
  private getDebugMeshBounds(
    mesh: CellMesh,
    zRange?: readonly [number, number],
    clipBounds?: CellClipBounds,
  ): CellTile['bounds'] {
    // Refinement needs uncut bounds from the same mesh while its displayed cells may be clipped.
    const cache = clipBounds ? this.clippedDebugBounds : this.unclippedDebugBounds;
    let cached = cache.get(mesh);
    const previousClip = cached?.clipBounds;
    if (
      !cached ||
      cached.exaggeration !== this.exaggeration ||
      clipBounds?.some((value, index) => value !== previousClip?.[index])
    ) {
      cached = {
        exaggeration: this.exaggeration,
        clipBounds: clipBounds ? [...clipBounds] : undefined,
        ranges: new Map(),
      };
      cache.set(mesh, cached);
    }
    const key = zRange ? `${zRange[0]}:${zRange[1]}` : 'all';
    let bounds = cached.ranges.get(key);
    if (!bounds) {
      bounds = getCellMeshBounds(mesh, this.exaggeration, zRange, clipBounds);
      cached.ranges.set(key, bounds);
    }
    return bounds;
  }

  /**
   * Captures normalized chunk contributions without starting reads.
   * Geometry uses displayed common XYZ; pending refinement retains uncut requested bounds.
   * @param clipBounds - Kept common X/Y and physical-meter Z bounds applied before exaggeration.
   * @returns Undefined until a view selects tiles.
   */
  getDebugState(clipBounds?: CellClipBounds): VoxelDebugState | undefined {
    if (!this.viewport || !this.selections.size) {
      return undefined;
    }
    const contributions = [...this.selections.values()].map((selection) => {
      const tile = this.displayed.get(selection.id);
      const requested =
        tile?.bounds ??
        getCellTileBounds(
          selection.field,
          selection.columnOffset,
          selection.rowOffset,
          this.exaggeration,
        );
      return {
        displayed:
          tile && clipBounds
            ? this.getDebugMeshBounds(tile.mesh, undefined, clipBounds)
            : requested,
        requested,
        pending: this.pending.has(selection.id),
      };
    });
    const envelope = contributions
      .flatMap((bounds) =>
        bounds.pending ? [bounds.displayed, bounds.requested] : [bounds.displayed],
      )
      .filter((box) => box[0] < box[3] && box[1] < box[4] && box[2] < box[5]);
    const min: Vector3 = envelope.length
      ? [
          Math.min(...envelope.map((box) => box[0])),
          Math.min(...envelope.map((box) => box[1])),
          Math.min(...envelope.map((box) => box[2])),
        ]
      : [0, 0, 0];
    const max: Vector3 = envelope.length
      ? [
          Math.max(...envelope.map((box) => box[3])),
          Math.max(...envelope.map((box) => box[4])),
          Math.max(...envelope.map((box) => box[5])),
        ]
      : min;
    const extent: Vector3 = [
      Math.max(1e-6, max[0] - min[0]),
      Math.max(1e-6, max[1] - min[1]),
      Math.max(1e-6, max[2] - min[2]),
    ];
    const geometry: VoxelGeometry = { dimensions: [1, 1, 1], origin: min, spacing: extent };
    const chunks: VoxelDebugChunk[] = [...this.selections.values()].flatMap((selection, i) => {
      const tile = this.displayed.get(selection.id),
        contribution = contributions[i],
        box =
          contribution?.displayed ??
          getCellTileBounds(
            selection.field,
            selection.columnOffset,
            selection.rowOffset,
            this.exaggeration,
          ),
        requestedBox = contribution?.requested ?? box,
        pendingLoad = this.pending.get(selection.id);
      const result: VoxelDebugChunk[] = [];
      const levelIndices = tile
        ? [tile.levelIndex, ...(pendingLoad ? [Number(pendingLoad.key.split('@')[1])] : [])]
        : [pendingLoad ? Number(pendingLoad.key.split('@')[1]) : selection.levelIndex];
      for (const levelIndex of new Set(levelIndices)) {
        const displayed = tile?.levelIndex === levelIndex;
        const levelBox = displayed ? box : requestedBox;
        const normalize = (start: number): Vector3 => [
          (Number(levelBox[start]) - min[0]) / extent[0],
          (Number(levelBox[start + 1]) - min[1]) / extent[1],
          (Number(levelBox[start + 2]) - min[2]) / extent[2],
        ];
        const path = `${selection.field.path}/${selection.field.metadata.levels[levelIndex]?.path}`;
        const array = this.openedArrays.get(path),
          [depth, rows, columns] = array?.chunks ?? [];
        if (!depth || !rows || !columns) {
          result.push({
            id: `${selection.id} L${levelIndex} metadata`,
            min: normalize(0),
            max: normalize(3),
            selected: true,
            priority: selection.priority,
            status: pendingLoad ? 'loading' : 'queued',
          });
          continue;
        }
        const factor = 2 ** levelIndex,
          cy = Math.floor(selection.rowOffset / factor / rows),
          cx = Math.floor(selection.columnOffset / factor / columns);
        for (let z = 0; z < selection.field.dimensions[2]; z += depth) {
          const chunkBounds = tile
            ? this.getDebugMeshBounds(
                tile.mesh,
                [z, Math.min(z + depth, selection.field.dimensions[2])],
                displayed ? clipBounds : undefined,
              )
            : levelBox;
          const toNormalized = (start: number): Vector3 => [
            (Number(chunkBounds[start]) - min[0]) / extent[0],
            (Number(chunkBounds[start + 1]) - min[1]) / extent[1],
            (Number(chunkBounds[start + 2]) - min[2]) / extent[2],
          ];
          const key = `/${path}:${z / depth},${cy},${cx}`;
          const state = this.chunks.getStatus(key);
          result.push({
            id: `${selection.id} L${levelIndex} c/${z / depth}/${cy}/${cx}${displayed ? ' displayed' : ' pending'}`,
            min: toNormalized(0),
            max: toNormalized(3),
            selected: true,
            priority: selection.priority,
            empty:
              displayed &&
              (chunkBounds[0] >= chunkBounds[3] ||
                chunkBounds[1] >= chunkBounds[4] ||
                chunkBounds[2] >= chunkBounds[5]),
            status: displayed
              ? 'ready'
              : state === 'loading'
                ? 'loading'
                : state === 'cached'
                  ? 'cached'
                  : this.failures.has(`${selection.id}@${levelIndex}`)
                    ? 'error'
                    : 'queued',
            details: `${factor * (selection.field.metadata.levels[0]?.affine[0] ?? 0)} source Mercator units per XY cell. ${displayed ? 'displayed' : 'requested'} scalar chunk ${path}/c/${z / depth}/${cy}/${cx}. Bounds show this tile’s native-mask contribution.`,
          });
        }
      }
      return result;
    });
    return {
      frameIndex: 0,
      geometry,
      volumeToClip: new Matrix4(this.viewport.viewProjectionMatrix).translate(min).scale(extent),
      chunks,
      cacheBytes: this.chunks.byteLength + this.meshBytes,
      maxCacheBytes:
        (this.options.maxCacheBytes ?? 192 * 1048576) +
        (this.options.maxMeshBytes ?? 256 * 1048576),
      reusedView: false,
    };
  }
  /** Cancels queued and active reads and releases all retained CPU grids. GPU resources belong to layers. */
  dispose(): void {
    this.lifetime.abort();
    this.storeLifetime.abort();
    for (const pendingLoad of this.pending.values()) {
      pendingLoad.controller.abort();
    }
    this.pending.clear();
    this.chunks.clear();
    this.meshCache.clear();
    this.meshBufferRefs.clear();
    this.displayed.clear();
    this.meshBytes = 0;
    this.chunkQueries.clear();
    this.openedArrays.clear();
    this.arrayOpenPromises.clear();
    this.levelIndexHistory.clear();
    this.selections.clear();
    this.failures.clear();
    this.listeners.clear();
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
    }
    if (this.frameRequest !== undefined) {
      cancelAnimationFrame(this.frameRequest);
    }
  }
}

import type { Vector3, VoxelGeometry } from 'deck.gl-voxel';
import type { VoxelDebugChunk, VoxelDebugState } from '../diagnostics.js';
import type { PreparedGrid } from '../grid-preparation/grid-types.js';
import {
  createRegularVerticalCoordinates,
  getRegularVerticalAxis,
} from '../grid-preparation/vertical-coordinates.js';
import { GridReader, type ZarrGridReaderOptions } from '../grid-reader.js';
import { openZarrGridReader } from '../open-grid-reader.js';
import { getGridEdges } from '../renderer-inputs/map-coordinates.js';
import type { MercatorResamplingPlan } from '../renderer-inputs/mercator-resampling.js';
import { createGridVolumeLayout } from '../renderer-inputs/prepare-volume.js';
import type { ZarrStoreInput } from '../storage/store-types.js';
import {
  type GridChunkSelection,
  getChunkOutputRanges,
  selectGridChunks,
} from './visible-chunks.js';

/**
 * Camera request for display bounds normalized from [0, 0, 0] to [1, 1, 1].
 * volumeToClip maps those positions to the camera's [x, y, z, w] coordinates.
 * A point is inside when x and y and z are each between -w and w.
 * Keep w until after visibility checks so boxes crossing
 * behind the camera are not discarded early.
 */
export interface GridViewOptions {
  /** Fixed non-spatial indices. Time is selected by frameIndex. */
  readonly selection?: Readonly<Record<number, number>>;
  /** Prepared sample progress shared by both renderers. */
  readonly onGridProgress?: ((grid: PreparedGrid) => void) | undefined;

  readonly volumeToClip: readonly number[];
  readonly signal: AbortSignal;
  readonly clipBounds?: readonly [number, number, number, number, number, number];
  /**
   * Added to each chunk's distance from the screen center. Lower totals start first.
   * Reads that have already started are not interrupted.
   * @default 0
   */
  readonly priority?: number;
}

/** One view of a shared source. Disposing it never closes a caller-owned GridReader. */
export interface GridViewReader {
  readonly gridReader: GridReader;
  /**
   * Regular display bounds when available. A fixed source region or requested vertical sampling
   * disables camera selection.
   */
  readonly geometry: VoxelGeometry | undefined;
  /** Available time indices. Static fields have one frame. */
  readonly frameCount: number;
  /** Reads diagnostics without fetching data or changing scheduling priority. */
  getDebugState(): VoxelDebugState | undefined;
  /** Cancels this view. A source supplied by the caller remains usable by other views. */
  dispose(): void;
  /** Selected level relative to the field. Direct arrays use '.'. */
  readonly levelPath: string;
  /**
   * Prepares values and physical coordinates without GPU
   * resources. Treat cached arrays as read-only.
   */
  readPrepared(frameIndex: number, options?: GridViewOptions): Promise<PreparedGrid>;
}

/**
 * Opens a numeric Zarr view for either render mode.
 * GeoZarr supplies map placement. Plain Zarr needs an explicit layout.
 * Opening reads metadata and shared height axes without
 * reading scalar chunks or per-column heights.
 * An existing GridReader shares source chunks but keeps its own options and cache budget.
 * Dispose releases this view. It also disposes the source if this function opened it.
 * @throws If selection or placement is unsupported.
 */
export async function openZarrGridViewReader(
  input: ZarrStoreInput | GridReader,
  options: ZarrGridReaderOptions = {},
): Promise<GridViewReader> {
  const ownsSource = !(input instanceof GridReader);
  const source = input instanceof GridReader ? input : await openZarrGridReader(input, options);
  const sourceOptions = source.options;

  try {
    const coordinate = source.field.coordinates.find((entry) => entry.role === 'z');
    const hasColumnHeights = coordinate && coordinate.array.shape.length > 1;
    const description = hasColumnHeights ? undefined : await source.describe(0, options.signal);
    const regular =
      sourceOptions.vertical ?? (description && getRegularVerticalAxis(description.vertical));
    let geometry: VoxelGeometry | undefined;
    let resampling: MercatorResamplingPlan | undefined;

    if (description && regular) {
      const grid = { ...description, vertical: createRegularVerticalCoordinates(regular) };
      const edges = getGridEdges(grid);
      const canProjectVolume = edges.crs !== 'EPSG:4326' || (edges.dx > 0 && edges.dy < 0);
      const layout = canProjectVolume ? createGridVolumeLayout(grid) : undefined;

      geometry = layout?.geometry;
      resampling = layout?.resampling;
    }

    return createGridViewReader(source, geometry, resampling, ownsSource);
  } catch (error) {
    if (ownsSource) {
      source.dispose();
    }

    throw error;
  }
}

/** Keeps the camera and displayed grid separate from the shared source reader. */
function createGridViewReader(
  source: GridReader,
  geometry: VoxelGeometry | undefined,
  resampling: MercatorResamplingPlan | undefined,
  ownsSource: boolean,
): GridViewReader {
  const lifetime = new AbortController();
  let lastView: { key: string; grid: PreparedGrid } | undefined;
  let debug: VoxelDebugState | undefined;
  const axes = source.field.dimensions.map((dimension) => dimension.role);
  const spatialAxisIndices: Vector3 = [axes.indexOf('x'), axes.indexOf('y'), axes.indexOf('z')];
  const chunkSize: Vector3 = [
    source.field.array.chunks[spatialAxisIndices[0]] ?? 1,
    source.field.array.chunks[spatialAxisIndices[1]] ?? 1,
    source.field.array.chunks[spatialAxisIndices[2]] ?? 1,
  ];
  const cameraSupported = !source.options.region && !source.options.vertical && Boolean(geometry);

  const readPrepared = async (
    frameIndex: number,
    options?: GridViewOptions,
  ): Promise<PreparedGrid> => {
    lifetime.signal.throwIfAborted();
    options?.signal.throwIfAborted();

    const selection = source.resolveSelection(frameIndex, options?.selection);

    if (!Number.isFinite(options?.priority ?? 0)) {
      throw new Error('Grid read priority must be finite.');
    }

    const signal = options ? AbortSignal.any([options.signal, lifetime.signal]) : lifetime.signal;
    const chunks: Omit<VoxelDebugChunk, 'status'>[] = [];
    let selectedChunks: GridChunkSelection[] | undefined;

    if (cameraSupported && options) {
      if (
        options.volumeToClip.length !== 16 ||
        !Array.from(options.volumeToClip).every(Number.isFinite)
      ) {
        throw new Error('volumeToClip must contain sixteen finite values.');
      }

      const clip = options.clipBounds ?? [0, 0, 0, 1, 1, 1];

      if (
        clip.length !== 6 ||
        !clip.every((value) => Number.isFinite(value) && value >= 0 && value <= 1) ||
        [0, 1, 2].some((axis) => (clip[axis] ?? 0) > (clip[axis + 3] ?? 1))
      ) {
        throw new Error('View clipBounds must be ordered normalized bounds.');
      }

      selectedChunks = selectGridChunks(
        {
          dimensions: source.dimensions,
          axes,
          chunks: source.field.array.chunks,
          fixedDimensionIndices: selection,
          spatialAxisIndices,
          chunkSize,
          outputColumnRanges: getChunkOutputRanges(
            resampling?.columns,
            source.dimensions[0],
            chunkSize[0],
          ),
          outputRowRanges: getChunkOutputRanges(
            resampling?.rows,
            source.dimensions[1],
            chunkSize[1],
          ),
        },
        frameIndex,
        options.volumeToClip,
        clip,
        chunks,
      );
    }

    const key = JSON.stringify([
      frameIndex,
      selection,
      selectedChunks?.map((chunk) => chunk.key).sort(),
    ]);
    const reusedView = lastView?.key === key;
    const cachedChunkIds = new Set(
      selectedChunks
        ?.filter((chunk) => source.cache.has(source.field.array, chunk.coordinates))
        .map((chunk) => chunk.key),
    );
    const updateDebug = (finished: boolean, failure?: 'cancelled' | 'error'): void => {
      if (!options || !geometry) {
        return;
      }

      debug = {
        frameIndex,
        geometry,
        volumeToClip: options.volumeToClip,
        cacheBytes: source.cache.byteLength,
        maxCacheBytes: source.options.maxCacheBytes ?? 64 * 1024 * 1024,
        reusedView,
        chunks: chunks.map((chunk) => {
          const status = source.cache.getStatus(
            source.field.array,
            chunk.id.split(',').map(Number),
          );

          return {
            ...chunk,
            status: !chunk.selected
              ? 'outside'
              : cachedChunkIds.has(chunk.id)
                ? 'cached'
                : (failure ?? (finished ? 'ready' : status === 'missing' ? 'queued' : status)),
          };
        }),
      };
    };

    if (lastView?.key === key) {
      updateDebug(true);

      return lastView.grid;
    }

    updateDebug(false);

    try {
      const grid = await source.read(frameIndex, {
        signal,
        ...(options && {
          priority: options.priority,
          selection: options.selection,
        }),
        ...(selectedChunks && {
          readRegions: selectedChunks.map((chunk) => ({
            start: chunk.start,
            end: chunk.end,
            priority: chunk.priority,
          })),
        }),
        ...(options?.onGridProgress && { onProgress: options.onGridProgress }),
      });

      options?.signal.throwIfAborted();

      lastView = { key, grid };

      updateDebug(true);

      return grid;
    } catch (error) {
      updateDebug(false, options?.signal.aborted ? 'cancelled' : 'error');
      throw error;
    }
  };

  return {
    gridReader: source,
    get geometry() {
      return geometry;
    },
    frameCount: source.frameCount,
    levelPath: source.field.level?.path ?? '.',
    readPrepared,
    getDebugState: () =>
      debug && {
        ...debug,
        cacheBytes: source.cache.byteLength,
        chunks: debug.chunks.map((chunk) => {
          if (chunk.status !== 'queued' && chunk.status !== 'loading') {
            return chunk;
          }

          const status = source.cache.getStatus(
            source.field.array,
            chunk.id.split(',').map(Number),
          );

          return {
            ...chunk,
            status: status === 'missing' ? 'queued' : status === 'cached' ? 'ready' : status,
          };
        }),
      },
    dispose() {
      lifetime.abort(new Error('The Zarr reader has been disposed.'));
      lastView = undefined;
      debug = undefined;

      if (ownsSource) {
        source.dispose();
      }
    },
  };
}

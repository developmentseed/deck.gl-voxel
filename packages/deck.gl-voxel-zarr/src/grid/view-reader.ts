import type { Vector3, VoxelGeometry } from 'deck.gl-voxel';
import { BACKGROUND_PRIORITY } from '../cache/request-priority.js';
import type { VoxelDebugChunk, VoxelDebugState } from '../diagnostics.js';
import { getGridEdges } from '../projection/grid.js';
import type { MercatorResamplingPlan } from '../projection/mercator-resampling.js';
import type { ZarrStoreInput } from '../storage/types.js';
import { createGridVolumeLayout, prepareGridVolume } from '../volume/from-grid.js';
import { getChunkOutputRanges, selectVolumeChunks } from '../volume/selection.js';
import type { VolumeChunkSelection, VolumeReader, VolumeViewOptions } from '../volume/types.js';
import { openZarrGridReader } from './open.js';
import { GridReader } from './reader.js';
import type { ZarrGridReaderOptions } from './source-options.js';
import type { PreparedGrid } from './types.js';

/** One view of a shared source. Disposing it never closes a caller-owned GridReader. */
export interface GridViewReader extends VolumeReader {
  readonly gridReader: GridReader;
  /** Selected level relative to the field. Direct arrays use '.'. */
  readonly levelPath: string;
  /** Prepares values and physical coordinates for this view without creating renderer resources. */
  readPrepared(frameIndex: number, options?: VolumeViewOptions): Promise<PreparedGrid>;
}

import { createRegularVerticalCoordinates, getRegularVerticalAxis } from './vertical.js';

/**
 * Opens a view of a numeric Zarr field for either renderer.
 * GeoZarr supplies map placement. Plain Zarr requires an explicit layout.
 * Opening reads metadata and small shared height axes without loading scalar chunks or column heights.
 * Volume sampling requires regular physical heights or an explicit vertical sampling axis.
 * Passing an existing GridReader shares native chunks while keeping this view independent.
 * Dispose releases this view. It also releases the source when this function opened it.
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

/** Keeps view state outside GridReader so source sharing never shares a camera or displayed grid. */
function createGridViewReader(
  source: GridReader,
  initialGeometry: VoxelGeometry | undefined,
  resampling: MercatorResamplingPlan | undefined,
  ownsSource: boolean,
): GridViewReader {
  const lifetime = new AbortController();
  let geometry = initialGeometry;
  let lastView: { key: string; grid: PreparedGrid } | undefined;
  let debug: VoxelDebugState | undefined;
  const axes = source.field.dimensions.map((dimension) => dimension.role);
  const spatialAxisIndices: Vector3 = [axes.indexOf('x'), axes.indexOf('y'), axes.indexOf('z')];
  const chunkSize: Vector3 = [
    source.field.array.chunks[spatialAxisIndices[0]] ?? 1,
    source.field.array.chunks[spatialAxisIndices[1]] ?? 1,
    source.field.array.chunks[spatialAxisIndices[2]] ?? 1,
  ];
  const cameraSupported =
    !source.options.region && !source.options.vertical && Boolean(initialGeometry);

  const readPrepared = async (
    frameIndex: number,
    options?: VolumeViewOptions,
    kind: 'view' | 'frame' = 'view',
  ): Promise<PreparedGrid> => {
    lifetime.signal.throwIfAborted();
    options?.signal.throwIfAborted();
    const signal = options ? AbortSignal.any([options.signal, lifetime.signal]) : lifetime.signal;
    const chunks: Omit<VoxelDebugChunk, 'status'>[] = [];
    let selected: VolumeChunkSelection[] | undefined;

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

      selected = selectVolumeChunks(
        {
          dimensions: source.dimensions,
          axes,
          chunks: source.field.array.chunks,
          fixedDimensionIndices: { ...source.options.fixedDimensionIndices, ...options.selection },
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
      options?.selection ?? {},
      selected?.map((chunk) => chunk.key).sort(),
    ]);
    const reusedView = lastView?.key === key;
    const foreground = (options?.priority ?? 0) < BACKGROUND_PRIORITY;
    const cached = new Set(
      selected
        ?.filter((chunk) => source.cache.has(source.field.array, chunk.coordinates))
        .map((chunk) => chunk.key),
    );
    const updateDebug = (finished: boolean, failure?: 'cancelled' | 'error'): void => {
      if (!foreground || kind === 'frame' || !options || !geometry) {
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
              : cached.has(chunk.id)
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
        ...(selected && {
          readRegions: selected.map((chunk) => ({
            start: chunk.start,
            end: chunk.end,
            priority: chunk.priority,
          })),
        }),
        ...(options?.onGridProgress && { onProgress: options.onGridProgress }),
      });
      options?.signal.throwIfAborted();

      if (foreground) {
        lastView = { key, grid };
      }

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
    async readFrame(frameIndex, signal) {
      const grid = await readPrepared(
        frameIndex,
        signal
          ? { signal, volumeToClip: [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, -1, -1, -1, 1] }
          : undefined,
        'frame',
      );
      const volume = prepareGridVolume(grid);
      geometry = volume;
      return volume;
    },
    async readView(frameIndex, options) {
      const grid = await readPrepared(frameIndex, {
        ...options,
        onGridProgress: options.onProgress
          ? (partial) => options.onProgress?.(prepareGridVolume(partial))
          : undefined,
      });
      const volume = prepareGridVolume(grid);
      geometry = volume;
      return volume;
    },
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

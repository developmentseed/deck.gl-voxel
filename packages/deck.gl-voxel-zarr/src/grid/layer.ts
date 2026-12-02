import { CompositeLayer, type DefaultProps, type UpdateParameters } from '@deck.gl/core';
import { Matrix4 } from '@math.gl/core';
import { type CellMesh, getVoxelVolumeToCommon, type VoxelData, VoxelLayer } from 'deck.gl-voxel';
import { BACKGROUND_PRIORITY } from '../cache/request-priority.js';
import { prepareGridCells } from '../cells/from-grid.js';
import { equalOptions } from '../deck/prop-comparison.js';
import {
  createZarrTransport,
  fetchZarrRequest,
  type ZarrLoadOptions,
} from '../deck/zarr-request.js';
import { DEFAULT_MAX_CELLS } from '../limits.js';
import type { ZarrStoreInput } from '../storage/types.js';
import { FrameCache } from '../volume/frame-cache.js';
import { prepareGridVolume } from '../volume/from-grid.js';
import type { VolumeReader, VolumeViewOptions } from '../volume/types.js';
import type { GridLoadingLayerProps } from './layer-props.js';
import type { GridReader } from './reader.js';
import type { PreparedGrid } from './types.js';
import { openZarrGridViewReader } from './view-reader.js';

export type {
  GridCellLoadingLayerProps,
  GridLoadingLayerProps,
  VolumeLoadingLayerProps,
  ZarrGridSourceOptions,
  ZarrVolumeSourceOptions,
} from './layer-props.js';

const DEFAULT_MAX_CACHE_BYTES = 64 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT = 0;

/**
 * Loads visible Zarr chunks and draws them as they arrive with {@link VoxelLayer}
 * Readers without camera support load whole frames
 * Keep the same layer ID to reuse the reader across frame and style changes
 * Source changes cancel old reads and cancelled reads cannot publish results
 * Previous data stays visible until replacement data arrives
 * A failed read restores the last complete volume or clears the layer if none exists
 * Removing the layer cancels reads and disposes the reader
 * The child VoxelLayer releases GPU resources when its volume changes or the child is removed
 */
export class GridLoadingLayer extends CompositeLayer<GridLoadingLayerProps> {
  static override layerName = 'ZarrGridLayer';
  static override defaultProps: DefaultProps<GridLoadingLayerProps> = {
    coordinateSystem: 'cartesian',
    renderMode: 'volume',
    source: '',
    sourceOptions: { type: 'object', value: {}, equal: equalOptions },
    fetch: { type: 'function', value: fetchZarrRequest, compare: true },
    loadOptions: { type: 'object', value: {}, equal: equalOptions },
    frameIndex: 0,
    preload: false,
    maxRequests: 6,
    debounceTime: 80,
    maxCacheBytes: DEFAULT_MAX_CACHE_BYTES,
    requestTimeout: DEFAULT_REQUEST_TIMEOUT,
  };

  declare state: {
    grid: PreparedGrid | undefined;
    completeGrid: PreparedGrid | undefined;
    meshes: CellMesh[] | undefined;
    completeMeshes: CellMesh[] | undefined;
    volume: VoxelData | undefined;
    completeVolume: VoxelData | undefined;
    loading: boolean;
    buffering: boolean;
    lifecycle: {
      frameCachePromise: Promise<FrameCache> | undefined;
      reader: VolumeReader | undefined;
      timer: ReturnType<typeof setTimeout> | undefined;
      frameCache: FrameCache | undefined;
      opening: AbortController | undefined;
      reading: AbortController | undefined;
      preloading: AbortController | undefined;
      preparing: AbortController | undefined;
    };
  };

  private get current(): GridLoadingLayer {
    const layer = this.getCurrentLayer();
    return layer instanceof GridLoadingLayer ? layer : this;
  }

  override initializeState(): void {
    this.setState({
      grid: undefined,
      completeGrid: undefined,
      meshes: undefined,
      completeMeshes: undefined,
      volume: undefined,
      completeVolume: undefined,
      loading: false,
      buffering: false,
      lifecycle: {
        frameCachePromise: undefined,
        reader: undefined,
        timer: undefined,
        frameCache: undefined,
        opening: undefined,
        reading: undefined,
        preloading: undefined,
        preparing: undefined,
      },
    });
  }

  /** Whether the current frame, its sublayer and the initial playback buffer are ready. */
  override get isLoaded(): boolean {
    return (
      super.isLoaded &&
      Boolean(this.props.renderMode === 'cells' ? this.state?.meshes : this.state?.volume) &&
      !this.state?.loading &&
      !this.state?.buffering
    );
  }

  override shouldUpdateState(params: UpdateParameters<this>): boolean {
    return super.shouldUpdateState(params) || Boolean(params.changeFlags.viewportChanged);
  }

  /** Starts opening in a promise so validation and I/O failures share the same error path. */
  override updateState({ props, oldProps, changeFlags }: UpdateParameters<this>): void {
    const lifecycle = this.state.lifecycle;
    const sourceChanged =
      !lifecycle.frameCachePromise ||
      props.source !== oldProps.source ||
      !equalOptions(props.sourceOptions, oldProps.sourceOptions) ||
      props.fetch !== oldProps.fetch ||
      !equalOptions(props.loadOptions, oldProps.loadOptions) ||
      props.maxCells !== oldProps.maxCells ||
      props.maxCacheBytes !== oldProps.maxCacheBytes ||
      props.maxRequests !== oldProps.maxRequests ||
      props.requestTimeout !== oldProps.requestTimeout;

    if (sourceChanged) {
      clearTimeout(lifecycle.timer);
      lifecycle.timer = undefined;
      lifecycle.preparing?.abort();
      lifecycle.reader?.dispose?.();
      lifecycle.reader = undefined;
      lifecycle.opening?.abort();
      lifecycle.reading?.abort();
      this.cancelPreload();
      lifecycle.frameCache = undefined;
      const request = new AbortController();
      lifecycle.opening = request;
      lifecycle.frameCachePromise = Promise.resolve()
        .then(async () => {
          request.signal.throwIfAborted();
          const maxCells = props.maxCells ?? props.sourceOptions?.maxCells ?? DEFAULT_MAX_CELLS;
          const maxBytes = props.maxCacheBytes ?? DEFAULT_MAX_CACHE_BYTES;
          const timeout = props.requestTimeout ?? DEFAULT_REQUEST_TIMEOUT;
          const maxRequests = props.maxRequests ?? 6;
          if (
            !Number.isSafeInteger(maxBytes) ||
            maxBytes < 0 ||
            !Number.isSafeInteger(timeout) ||
            timeout < 0
          ) {
            throw new Error('maxCacheBytes and requestTimeout must be nonnegative safe integers.');
          }
          if (!Number.isSafeInteger(maxRequests) || maxRequests < 1) {
            throw new Error('maxRequests must be a positive safe integer.');
          }
          if (!Number.isSafeInteger(maxCells) || maxCells < 1) {
            throw new Error('maxCells must be a positive safe integer.');
          }
          const signal = this.requestSignal(request);
          const input =
            typeof props.source === 'function'
              ? await props.source(signal, { maxCells, maxCacheBytes: maxBytes, maxRequests })
              : props.source;
          if (signal.aborted) {
            if (isVolumeReader(input)) {
              input.dispose?.();
            }
            signal.throwIfAborted();
          }
          const reader = isVolumeReader(input)
            ? input
            : await openZarrGridViewReader(input, {
                ...props.sourceOptions,
                signal,
                ...(typeof input === 'string'
                  ? {
                      fetch: createZarrTransport(
                        this.parent ?? this,
                        props.fetch,
                        this.getLoadOptions(),
                      ),
                    }
                  : {}),
                maxCells,
                maxCacheBytes: maxBytes,
                maxRequests,
              });
          if (signal.aborted) {
            reader.dispose?.();
            signal.throwIfAborted();
          }
          return reader;
        })
        .then((reader) => {
          if (request.signal.aborted) {
            reader.dispose?.();
          }
          request.signal.throwIfAborted();
          lifecycle.reader = reader;
          this.current.props.onSourceLoad?.(reader);
          const frameCache = new FrameCache(
            reader,
            props.maxCacheBytes ?? DEFAULT_MAX_CACHE_BYTES,
            props.maxRequests ?? 6,
          );
          lifecycle.frameCache = frameCache;
          return frameCache;
        });
    }

    if (
      sourceChanged ||
      props.frameIndex !== oldProps.frameIndex ||
      !equalOptions(props.selection, oldProps.selection)
    ) {
      clearTimeout(lifecycle.timer);
      lifecycle.timer = undefined;
      void this.readFrame();
    } else if (
      props.renderMode !== oldProps.renderMode ||
      (props.renderMode === 'cells' &&
        (props.palette.length !==
          (oldProps.renderMode === 'cells' ? oldProps.palette?.length : undefined) ||
          !equalOptions(props.valueRange, oldProps.valueRange)))
    ) {
      this.cancelPreload();

      if (this.state.grid) {
        void this.displayGrid(this.state.grid, undefined, 'style').catch((error: unknown) =>
          this.reportPreparationError(error),
        );
      } else {
        void this.readFrame();
      }
    } else if (
      lifecycle.reader?.readView &&
      lifecycle.reader.geometry &&
      (changeFlags?.viewportChanged ||
        props.modelMatrix !== oldProps.modelMatrix ||
        props.coordinateSystem !== oldProps.coordinateSystem ||
        (props.renderMode === 'cells' &&
          props.exaggeration !==
            (oldProps.renderMode === 'cells' ? oldProps.exaggeration : undefined)) ||
        !equalOptions(props.coordinateOrigin, oldProps.coordinateOrigin) ||
        !equalOptions(
          props.renderMode === 'cells' ? undefined : props.clipBounds,
          oldProps.renderMode === 'cells' ? undefined : oldProps.clipBounds,
        ))
    ) {
      this.cancelPreload();
      clearTimeout(lifecycle.timer);
      this.setActivity('loading', true);
      lifecycle.timer = setTimeout(() => {
        lifecycle.timer = undefined;
        void this.current.readFrame();
      }, props.debounceTime ?? 80);
    } else if (props.preload !== oldProps.preload) {
      if (props.preload) {
        if (lifecycle.frameCache) {
          this.startPreload(lifecycle.frameCache);
        }
      } else {
        this.cancelPreload();
      }
    }
  }

  /** HTTP settings for URL-source requests. Custom openers configure their own transport. */
  override getLoadOptions(): ZarrLoadOptions {
    return this.props.loadOptions ?? {};
  }

  private viewOptions(signal: AbortSignal): VolumeViewOptions | undefined {
    const current = this.current;
    const reader = current.state.lifecycle.reader;
    const viewport = current.context?.viewport;
    if (!reader?.readView || !reader.geometry || !viewport) {
      return undefined;
    }
    const geometry = reader.geometry;
    const exaggeration =
      current.props.renderMode === 'cells' ? (current.props.exaggeration ?? 1) : 1;
    const volume =
      exaggeration === 1
        ? geometry
        : {
            ...geometry,
            origin: [
              geometry.origin?.[0] ?? 0,
              geometry.origin?.[1] ?? 0,
              (geometry.origin?.[2] ?? 0) * exaggeration,
            ] as const,
            spacing: [
              geometry.spacing?.[0] ?? 1,
              geometry.spacing?.[1] ?? 1,
              (geometry.spacing?.[2] ?? 1) * exaggeration,
            ] as const,
          };
    const volumeToClip = new Matrix4(viewport.viewProjectionMatrix).multiplyRight(
      getVoxelVolumeToCommon({ ...current.props, volume }, viewport),
    );
    return {
      volumeToClip,
      signal,
      ...(current.props.renderMode !== 'cells' &&
        current.props.clipBounds && { clipBounds: current.props.clipBounds }),
      ...(current.props.selection && { selection: current.props.selection }),
    };
  }

  private requestSignal(request: AbortController): AbortSignal {
    const timeout = this.props.requestTimeout ?? DEFAULT_REQUEST_TIMEOUT;
    return timeout > 0
      ? AbortSignal.any([request.signal, AbortSignal.timeout(timeout)])
      : request.signal;
  }

  private setActivity(kind: 'loading' | 'buffering', value: boolean): void {
    const current = this.current;
    const wasBusy = current.state.loading || current.state.buffering;
    current.setState({ [kind]: value });
    const busy = current.state.loading || current.state.buffering;
    if (busy !== wasBusy) {
      current.props.onLoadStateChange?.(busy);
    }
  }

  private cancelPreload(): void {
    this.state.lifecycle.preloading?.abort();
    this.state.lifecycle.preloading = undefined;
    this.setActivity('buffering', false);
  }

  private startPreload(frameCache: FrameCache): void {
    const lifecycle = this.state.lifecycle;
    if (
      this.props.renderMode === 'cells' ||
      !this.props.preload ||
      lifecycle.preloading ||
      frameCache.frameCount < 2
    ) {
      return;
    }
    const request = new AbortController();
    const start = this.props.frameIndex ?? 0;
    const count = Math.min(2, frameCache.frameCount - 1);
    const reader = lifecycle.reader;
    const viewOptions = this.viewOptions(request.signal);
    const sharedPreparation = Boolean(reader?.readPrepared);
    if (!viewOptions && frameCache.isComplete) {
      return;
    }
    lifecycle.preloading = request;
    this.setActivity(
      'buffering',
      Boolean(viewOptions) ||
        sharedPreparation ||
        Array.from({ length: count }, (_, offset) =>
          frameCache.has((start + offset + 1) % frameCache.frameCount),
        ).includes(false),
    );
    void (async () => {
      try {
        for (
          let offset = 1;
          offset <= (viewOptions || sharedPreparation ? count : frameCache.frameCount);
          offset++
        ) {
          const signal = this.requestSignal(request);
          if (reader?.readPrepared) {
            await reader.readPrepared((start + offset) % frameCache.frameCount, {
              ...(viewOptions ?? {
                volumeToClip: [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, -1, -1, -1, 1],
              }),
              signal,
              priority: BACKGROUND_PRIORITY,
              ...(this.props.selection && { selection: this.props.selection }),
            });
          } else if (viewOptions && reader?.readView) {
            await reader.readView((start + offset) % frameCache.frameCount, {
              ...viewOptions,
              signal,
              priority: BACKGROUND_PRIORITY,
            });
          } else {
            await frameCache.read((start + offset) % frameCache.frameCount, signal);
          }
          signal.throwIfAborted();
          if (offset === count) {
            this.setActivity('buffering', false);
          }
        }
      } catch (error: unknown) {
        if (!request.signal.aborted && this.current.state.buffering) {
          this.current.raiseError(
            error instanceof Error ? error : new Error(String(error)),
            'buffering Zarr volume',
          );
        }
      } finally {
        if (lifecycle.preloading === request) {
          lifecycle.preloading = undefined;
          this.setActivity('buffering', false);
        }
      }
    })();
  }

  /** Debounced view changes let useful reads finish before replacing them with the next view. */
  private async readFrame(): Promise<void> {
    const lifecycle = this.state.lifecycle;
    lifecycle.reading?.abort();
    lifecycle.preparing?.abort();
    const request = new AbortController();
    lifecycle.reading = request;
    const frameIndex = this.props.frameIndex ?? 0;
    this.setActivity('loading', true);

    try {
      const frameCache = await lifecycle.frameCachePromise;
      request.signal.throwIfAborted();
      if (!frameCache) {
        return;
      }
      const signal = this.requestSignal(request);
      const reader = lifecycle.reader;
      const viewOptions = this.viewOptions(signal);
      if (reader?.readPrepared) {
        const options: VolumeViewOptions = {
          ...(viewOptions ?? {
            volumeToClip: [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, -1, -1, -1, 1],
            signal,
          }),
          ...(this.current.props.selection && { selection: this.current.props.selection }),
          onGridProgress: (partial) => {
            if (!signal.aborted) {
              this.current.props.onGridProgress?.(partial);
              void this.current.displayGrid(partial, signal).catch((error: unknown) => {
                if (!signal.aborted) {
                  this.reportPreparationError(error);
                }
              });
            }
          },
        };
        const grid = await reader.readPrepared(frameIndex, options);
        signal.throwIfAborted();
        await this.current.displayGrid(grid, signal, 'complete');
        signal.throwIfAborted();
        this.current.props.onGridLoad?.(grid);
        this.current.startPreload(frameCache);
        return;
      }

      if (this.current.props.renderMode === 'cells') {
        throw new Error(
          'Cells require a shared Zarr field reader. Custom dense readers support volume modes only.',
        );
      }

      const volume =
        viewOptions && reader?.readView
          ? await reader.readView(frameIndex, {
              ...viewOptions,
              onProgress: (partial) => {
                if (!signal.aborted) {
                  const current = this.current;
                  current.setState({ volume: partial });
                  current.props.onVolumeProgress?.(partial);
                }
              },
            })
          : await frameCache.read(frameIndex, signal);
      signal.throwIfAborted();
      request.signal.throwIfAborted();
      const current = this.current;
      current.setState({ volume, completeVolume: volume });
      current.props.onVolumeLoad?.(volume);
      current.startPreload(frameCache);
    } catch (error: unknown) {
      if (!request.signal.aborted && !(error instanceof Error && error.name === 'AbortError')) {
        this.current.state.lifecycle.preparing?.abort();
        this.current.setState({
          volume: this.current.state.completeVolume,
          grid: this.current.state.completeGrid,
          meshes: this.current.state.completeMeshes,
        });
        this.current.raiseError(
          error instanceof Error ? error : new Error(String(error)),
          'loading Zarr volume',
        );
      }
    } finally {
      if (lifecycle.reading === request) {
        lifecycle.reading = undefined;
        this.setActivity('loading', false);
      }
    }
  }

  /** Only the newest mesh preparation may publish. Native reads and source caches remain shared. */
  private async displayGrid(
    grid: PreparedGrid,
    signal?: AbortSignal,
    update: 'progress' | 'complete' | 'style' = 'progress',
  ): Promise<void> {
    const current = this.current;
    const lifecycle = current.state.lifecycle;
    lifecycle.preparing?.abort();
    const preparing = new AbortController();
    lifecycle.preparing = preparing;
    const prepareSignal = signal ? AbortSignal.any([signal, preparing.signal]) : preparing.signal;
    const complete =
      update === 'complete' || (update === 'style' && current.state.completeGrid === grid);
    current.setState({ grid });

    if (current.props.renderMode === 'cells') {
      if (
        (current.props.coordinateSystem !== 'cartesian' &&
          current.props.coordinateSystem !== 'default') ||
        current.props.modelMatrix ||
        current.props.coordinateOrigin?.some((value) => value !== 0)
      ) {
        throw new Error(
          'Cells use common Cartesian coordinates. Supply physical placement in sourceOptions instead of a layer coordinate transform.',
        );
      }

      const meshes = await prepareGridCells(
        grid,
        current.props.palette.length / 4,
        current.props.valueRange ?? [0, 1],
        prepareSignal,
      );
      prepareSignal.throwIfAborted();
      this.current.setState({
        meshes,
        volume: undefined,
        completeVolume: undefined,
        ...(complete && { completeGrid: grid, completeMeshes: meshes }),
      });
    } else {
      const volume = prepareGridVolume(grid);
      prepareSignal.throwIfAborted();
      this.current.setState({
        volume,
        meshes: undefined,
        completeMeshes: undefined,
        ...(complete && { completeGrid: grid, completeVolume: volume }),
      });

      if (update === 'complete') {
        this.current.props.onVolumeLoad?.(volume);
      } else if (update === 'progress') {
        this.current.props.onVolumeProgress?.(volume);
      }
    }
  }

  private reportPreparationError(error: unknown): void {
    if (error instanceof Error && error.name === 'AbortError') {
      return;
    }

    this.current.raiseError(
      error instanceof Error ? error : new Error(String(error)),
      'preparing Zarr cells',
    );
  }

  override renderLayers(): VoxelLayer | VoxelLayer[] | null {
    if (this.props.renderMode === 'cells') {
      const props = this.props;
      return (this.state.meshes ?? [])
        .filter((mesh) => mesh.count > 0)
        .map(
          (mesh, index) =>
            new VoxelLayer({
              ...this.getSubLayerProps({ id: `cells-${index}` }),
              renderMode: 'cells',
              mesh,
              palette: props.palette,
              exaggeration: props.exaggeration ?? 1,
              visibleBins: props.visibleBins ?? 0xffffffff,
              ...(props.physicalClipBounds && { physicalClipBounds: props.physicalClipBounds }),
            }),
        );
    }
    const { volume } = this.state;
    if (!volume) {
      return null;
    }
    const {
      source: _source,
      sourceOptions: _sourceOptions,
      selection: _selection,
      onGridLoad: _onGridLoad,
      onGridProgress: _onGridProgress,
      frameIndex: _frameIndex,
      preload: _preload,
      maxCells: _maxCells,
      maxRequests: _maxRequests,
      debounceTime: _debounceTime,
      onVolumeProgress: _onVolumeProgress,
      maxCacheBytes: _maxCacheBytes,
      requestTimeout: _requestTimeout,
      onSourceLoad: _onSourceLoad,
      onVolumeLoad: _onVolumeLoad,
      onLoadStateChange: _onLoadStateChange,
      ...style
    } = this.props;
    return new VoxelLayer({ ...style, ...this.getSubLayerProps({ id: 'volume' }), volume });
  }

  override finalizeState(): void {
    clearTimeout(this.state.lifecycle.timer);
    this.state.lifecycle.timer = undefined;
    this.state.lifecycle.preparing?.abort();
    this.state.lifecycle.reader?.dispose?.();
    this.state.lifecycle.reader = undefined;
    this.state.lifecycle.opening?.abort();
    this.state.lifecycle.preloading?.abort();
    this.state.lifecycle.preloading = undefined;
    this.state.lifecycle.reading?.abort();
    this.state.lifecycle.reading = undefined;
    this.state.lifecycle.frameCache = undefined;
    this.state.lifecycle.frameCachePromise = undefined;
  }
}

/** Distinguishes a custom frame reader from a URL or a byte-addressable Zarr store. */
function isVolumeReader(input: ZarrStoreInput | GridReader | VolumeReader): input is VolumeReader {
  return typeof input === 'object' && 'readFrame' in input;
}

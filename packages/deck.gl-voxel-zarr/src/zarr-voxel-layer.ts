import { CompositeLayer, type DefaultProps, type UpdateParameters } from '@deck.gl/core';
import {
  type CellMesh,
  getVolumeRegionClipBounds,
  getVoxelVolumeToCommon,
  type VoxelData,
  VoxelLayer,
} from '@developmentseed/deck.gl-voxel';
import { Matrix4 } from '@math.gl/core';
import { DEFAULT_MAX_CELLS, type PreparedGrid } from './grid-preparation/grid-types.js';
import { DEFAULT_MAX_CACHE_BYTES, DEFAULT_MAX_REQUESTS } from './grid-reader.js';
import { createZarrTransport, fetchZarrRequest, type ZarrLoadOptions } from './layer-requests.js';
import { prepareGridCells } from './renderer-inputs/prepare-cells.js';
import { prepareGridVolume } from './renderer-inputs/prepare-volume.js';
import type { GridViewOptions, GridViewReader } from './viewport-loading/grid-view-reader.js';
import { openZarrGridViewReader } from './viewport-loading/grid-view-reader.js';
import { FULL_GRID_TO_CLIP } from './viewport-loading/visible-chunks.js';
import type { ZarrVoxelLayerProps } from './zarr-voxel-layer-props.js';

type PreparedDisplay = { readonly grid: PreparedGrid } & (
  | { readonly kind: 'cells'; readonly meshes: CellMesh[] }
  | { readonly kind: 'volume'; readonly volume: VoxelData }
);

// Wait for a brief pause in camera events before replacing the active view read.
// Frame changes bypass this delay. The default is an interaction tuning choice.
const DEFAULT_DEBOUNCE_MS = 80;

// Zero disables the deadline. Slow stores can finish unless the caller sets a timeout.
const DEFAULT_REQUEST_TIMEOUT = 0;

/**
 * Owns one Zarr view and renders its prepared samples as volume or cells.
 * Camera reads select chunks when regular display geometry is available.
 * Other fields read their configured selected region.
 * Keep the same layer ID to keep the field and source cache across time and render-mode changes.
 * Cancelled older reads cannot publish values or meshes.
 * Removing the layer cancels its view and renderer children release their GPU resources.
 * A GridReader supplied by the caller remains caller-owned.
 */
export class ZarrVoxelLayer extends CompositeLayer<ZarrVoxelLayerProps> {
  static override layerName = 'ZarrVoxelLayer';
  static override defaultProps: DefaultProps<ZarrVoxelLayerProps> = {
    coordinateSystem: 'cartesian',
    renderMode: 'volume',
    source: '',
    sourceOptions: { type: 'object', value: {}, equal: equalOptions },
    fetch: { type: 'function', value: fetchZarrRequest, compare: true },
    loadOptions: { type: 'object', value: {}, equal: equalOptions },
    frameIndex: 0,
    maxRequests: DEFAULT_MAX_REQUESTS,
    debounceTime: DEFAULT_DEBOUNCE_MS,
    maxCacheBytes: DEFAULT_MAX_CACHE_BYTES,
    requestTimeout: DEFAULT_REQUEST_TIMEOUT,
    valueRange: { type: 'array', value: [0, 1], compare: true },
  };

  /** Keeps the byte-request hook separate from Deck's generic fetch signature. */
  constructor(props: ZarrVoxelLayerProps);
  constructor(props: Pick<ZarrVoxelLayerProps, 'pickable' | 'renderMode'>) {
    super({ ...props, pickable: props.pickable ?? props.renderMode === 'cells' });
  }

  declare state: {
    displayed: PreparedDisplay | undefined;

    /** Last completed result to restore if a later read fails. */
    completed: PreparedDisplay | undefined;
    loading: boolean;
    lifecycle: {
      readerPromise: Promise<GridViewReader> | undefined;
      reader: GridViewReader | undefined;
      timer: ReturnType<typeof setTimeout> | undefined;
      opening: AbortController | undefined;
      reading: AbortController | undefined;

      /** Style changes use this grid while its cell meshes are still being prepared. */
      preparing: { controller: AbortController; grid: PreparedGrid } | undefined;
    };
  };

  // Deck replaces layer instances while keeping their state. Async callbacks
  // must publish through the current instance rather than the one that started I/O.
  private get current(): ZarrVoxelLayer {
    const layer = this.getCurrentLayer();

    return layer instanceof ZarrVoxelLayer ? layer : this;
  }

  override initializeState(): void {
    this.setState({
      displayed: undefined,
      completed: undefined,
      loading: false,
      lifecycle: {
        readerPromise: undefined,
        reader: undefined,
        timer: undefined,
        opening: undefined,
        reading: undefined,
        preparing: undefined,
      },
    });
  }

  /** Whether the requested frame and its renderer sublayer are ready. */
  override get isLoaded(): boolean {
    return (
      super.isLoaded &&
      this.state?.displayed?.kind === (this.props.renderMode === 'cells' ? 'cells' : 'volume') &&
      !this.state?.loading
    );
  }

  override shouldUpdateState(params: UpdateParameters<this>): boolean {
    return super.shouldUpdateState(params) || Boolean(params.changeFlags.viewportChanged);
  }

  private get usesAdaptiveReads(): boolean {
    // A caller-owned reader keeps its own settings. Layer sourceOptions may be
    // empty or different and cannot tell us how the opened reader actually behaves.
    return Boolean(this.state.lifecycle.reader?.gridReader.options.adaptive);
  }

  /** Starts opening in a promise so validation and I/O failures share the same error path. */
  override updateState({ props, oldProps, changeFlags }: UpdateParameters<this>): void {
    const lifecycle = this.state.lifecycle;
    const sourceChanged =
      !lifecycle.readerPromise ||
      props.source !== oldProps.source ||
      !equalOptions(props.sourceOptions, oldProps.sourceOptions) ||
      props.fetch !== oldProps.fetch ||
      !equalOptions(props.loadOptions, oldProps.loadOptions) ||
      props.maxCells !== oldProps.maxCells ||
      props.maxCacheBytes !== oldProps.maxCacheBytes ||
      props.maxRequests !== oldProps.maxRequests ||
      props.requestTimeout !== oldProps.requestTimeout;

    if (sourceChanged) {
      this.closeSource();

      const request = new AbortController();

      lifecycle.opening = request;
      lifecycle.readerPromise = this.openSource(request);
    }

    if (
      sourceChanged ||
      props.frameIndex !== oldProps.frameIndex ||
      !equalOptions(props.selection, oldProps.selection)
    ) {
      clearTimeout(lifecycle.timer);
      lifecycle.timer = undefined;
      void this.loadGrid();
    } else if (
      props.renderMode !== oldProps.renderMode ||
      (props.renderMode === 'cells' &&
        (props.palette.length !==
          (oldProps.renderMode === 'cells' ? oldProps.palette?.length : undefined) ||
          !equalOptions(props.valueRange, oldProps.valueRange)))
    ) {
      const grid = lifecycle.preparing?.grid ?? this.state.displayed?.grid;

      if (this.usesAdaptiveReads && !lifecycle.reading) {
        void this.loadGrid();
      } else if (grid) {
        void this.displayGrid(grid, undefined, 'style').catch((error: unknown) =>
          this.reportPreparationError(error),
        );
      } else {
        void this.loadGrid();
      }
    } else if (
      lifecycle.reader?.geometry &&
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
      clearTimeout(lifecycle.timer);
      this.setLoading(true);
      lifecycle.timer = setTimeout(() => {
        lifecycle.timer = undefined;
        void this.current.loadGrid();
      }, props.debounceTime ?? DEFAULT_DEBOUNCE_MS);
    }
  }

  private async openSource(request: AbortController): Promise<GridViewReader> {
    const props = this.props;
    const lifecycle = this.state.lifecycle;

    request.signal.throwIfAborted();

    const timeout = props.requestTimeout ?? DEFAULT_REQUEST_TIMEOUT;

    if (!Number.isSafeInteger(timeout) || timeout < 0) {
      throw new Error('requestTimeout must be a nonnegative safe integer.');
    }

    const signal = this.requestSignal(request);
    const input = typeof props.source === 'function' ? await props.source(signal) : props.source;

    signal.throwIfAborted();

    const reader = await openZarrGridViewReader(input, {
      ...props.sourceOptions,
      signal,
      ...(typeof input === 'string'
        ? {
            fetch: createZarrTransport(this, props.fetch, this.getLoadOptions()),
          }
        : {}),
      ...(props.maxCells !== undefined && { maxCells: props.maxCells }),
      ...(props.maxCacheBytes !== undefined && { maxCacheBytes: props.maxCacheBytes }),
      ...(props.maxRequests !== undefined && { maxRequests: props.maxRequests }),
    });

    if (signal.aborted) {
      reader.dispose();
      signal.throwIfAborted();
    }

    request.signal.throwIfAborted();
    lifecycle.reader = reader;
    this.current.props.onSourceLoad?.(reader);

    return reader;
  }

  /** HTTP settings for URL-source requests. Custom openers configure their own transport. */
  override getLoadOptions(): ZarrLoadOptions {
    return this.props.loadOptions ?? {};
  }

  private viewOptions(signal: AbortSignal): GridViewOptions | undefined {
    const current = this.current;
    const reader = current.state.lifecycle.reader;
    const viewport = current.context?.viewport;

    if (!reader?.geometry || !viewport) {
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
      viewportSize: [viewport.width, viewport.height],
      elevationMode: current.props.renderMode === 'cells' ? 'latitude' : 'uniform',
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

  private setLoading(loading: boolean): void {
    const current = this.current;

    if (current.state.loading !== loading) {
      current.setState({ loading });
      current.props.onLoadStateChange?.(loading);
    }
  }

  /** Replaces the active read and prevents cancelled reads from publishing late results. */
  private async loadGrid(): Promise<void> {
    const lifecycle = this.state.lifecycle;

    lifecycle.reading?.abort();
    this.cancelPreparation();

    const request = new AbortController();

    lifecycle.reading = request;

    const frameIndex = this.props.frameIndex ?? 0;
    const renderMode = this.props.renderMode;

    this.setLoading(true);

    try {
      const reader = await lifecycle.readerPromise;

      request.signal.throwIfAborted();

      if (!reader) {
        return;
      }

      const signal = this.requestSignal(request);
      const options: GridViewOptions = {
        ...(this.viewOptions(signal) ?? { volumeToClip: FULL_GRID_TO_CLIP, signal }),
        ...(this.current.props.selection && { selection: this.current.props.selection }),
        onGridProgress: (partial) => {
          if (!signal.aborted) {
            this.current.props.onGridProgress?.(partial);

            const displayed = this.current.state.displayed?.grid;

            // A partial grid for another camera region has holes where its chunks
            // have not arrived. Keep the completed coverage instead of flashing
            // those holes while the new region or resolution is being prepared.
            if (
              displayed &&
              this.current.usesAdaptiveReads &&
              (displayed.field.array.path !== partial.field.array.path ||
                !equalOptions(displayed.region, partial.region) ||
                !equalOptions(displayed.selection, partial.selection))
            ) {
              return;
            }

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
    } catch (error: unknown) {
      if (!request.signal.aborted && !(error instanceof Error && error.name === 'AbortError')) {
        this.current.cancelPreparation();
        this.current.setState({ displayed: this.current.state.completed });
        this.current.raiseError(
          error instanceof Error ? error : new Error(String(error)),
          'loading Zarr data',
        );
      }
    } finally {
      if (lifecycle.reading === request) {
        lifecycle.reading = undefined;
        this.setLoading(false);

        if (this.current.usesAdaptiveReads && renderMode !== this.current.props.renderMode) {
          void this.current.loadGrid();
        }
      }
    }
  }

  /** Prepares renderer input and ignores results from cancelled preparation. */
  private async displayGrid(
    grid: PreparedGrid,
    signal?: AbortSignal,
    update: 'progress' | 'complete' | 'style' = 'progress',
  ): Promise<void> {
    const current = this.current;
    const lifecycle = current.state.lifecycle;

    this.cancelPreparation();

    const preparing = { controller: new AbortController(), grid };

    lifecycle.preparing = preparing;

    const prepareSignal = signal
      ? AbortSignal.any([signal, preparing.controller.signal])
      : preparing.controller.signal;
    // A palette or renderer change can replace an already completed display.
    // Preserve its completed status so a later failed read restores this version.
    const complete =
      update === 'complete' || (update === 'style' && current.state.completed?.grid === grid);

    try {
      let displayed: PreparedDisplay;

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
          lifecycle.reader?.sourceBounds,
        );

        displayed = { kind: 'cells', grid, meshes };
      } else {
        displayed = {
          kind: 'volume',
          grid,
          volume: prepareGridVolume(grid, {
            ...(lifecycle.reader?.volumeElevationScale !== undefined && {
              elevationScale: lifecycle.reader.volumeElevationScale,
            }),
            alignToMapGrid: current.usesAdaptiveReads,
            ...(lifecycle.reader?.sourceBounds && { sourceBounds: lifecycle.reader.sourceBounds }),
            maxCells:
              current.props.maxCells ??
              lifecycle.reader?.gridReader.options.maxCells ??
              DEFAULT_MAX_CELLS,
          }),
        };
      }

      prepareSignal.throwIfAborted();
      this.current.setState({ displayed, ...(complete && { completed: displayed }) });

      if (displayed.kind === 'volume') {
        if (update === 'complete') {
          this.current.props.onVolumeLoad?.(displayed.volume);
        } else if (update === 'progress') {
          this.current.props.onVolumeProgress?.(displayed.volume);
        }
      }
    } finally {
      if (lifecycle.preparing === preparing) {
        lifecycle.preparing = undefined;
      }
    }
  }

  private reportPreparationError(error: unknown): void {
    if (error instanceof Error && error.name === 'AbortError') {
      return;
    }

    this.current.raiseError(
      error instanceof Error ? error : new Error(String(error)),
      'preparing Zarr rendering',
    );
  }

  override renderLayers(): VoxelLayer | VoxelLayer[] | null {
    const displayed = this.state.displayed;

    if (this.props.renderMode === 'cells') {
      const props = this.props;
      const meshes = displayed?.kind === 'cells' ? displayed.meshes : [];

      return meshes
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

    if (displayed?.kind !== 'volume') {
      return null;
    }

    const {
      source: _source,
      sourceOptions: _sourceOptions,
      selection: _selection,
      onGridLoad: _onGridLoad,
      onGridProgress: _onGridProgress,
      frameIndex: _frameIndex,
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

    return new VoxelLayer({
      ...style,
      ...this.getSubLayerProps({ id: 'volume' }),
      volume: displayed.volume,
      ...(this.props.clipBounds && { clipBounds: this.volumeClipBounds(displayed.volume) }),
    });
  }

  /** Keeps slice positions fixed in the full source extent while the displayed region changes. */
  private volumeClipBounds(
    volume: VoxelData,
  ): readonly [number, number, number, number, number, number] {
    const bounds = this.props.renderMode !== 'cells' ? this.props.clipBounds : undefined;
    const geometry = this.state.lifecycle.reader?.geometry;

    if (!bounds || !geometry || !this.current.usesAdaptiveReads) {
      return bounds ?? [0, 0, 0, 1, 1, 1];
    }

    return getVolumeRegionClipBounds(bounds, geometry, volume);
  }

  private cancelPreparation(): void {
    const lifecycle = this.state.lifecycle;

    lifecycle.preparing?.controller.abort();
    lifecycle.preparing = undefined;
  }

  /** Cancels this view without changing the displayed result or sending loading callbacks. */
  private closeSource(): void {
    const lifecycle = this.state.lifecycle;

    clearTimeout(lifecycle.timer);
    lifecycle.timer = undefined;
    this.cancelPreparation();
    lifecycle.opening?.abort();
    lifecycle.opening = undefined;
    lifecycle.reading?.abort();
    lifecycle.reading = undefined;
    lifecycle.reader?.dispose();
    lifecycle.reader = undefined;
    lifecycle.readerPromise = undefined;
  }

  override finalizeState(): void {
    this.closeSource();
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') {
    return false;
  }

  const prototype: unknown = Object.getPrototypeOf(value);

  return prototype === Object.prototype || prototype === null;
}

/**
 * Compares arrays and plain objects by value. Headers and
 * other objects must keep the same identity.
 */
function equalOptions(left: unknown, right: unknown): boolean {
  if (left === right) {
    return true;
  }

  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length &&
      left.every((value, index) => equalOptions(value, right[index]))
    );
  }

  if (!isPlainRecord(left) || !isPlainRecord(right)) {
    return false;
  }

  const keys = Object.keys(left);

  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && equalOptions(left[key], right[key]))
  );
}

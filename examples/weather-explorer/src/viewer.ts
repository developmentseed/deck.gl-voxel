import { Deck, MapView, type MapViewState, type PickingInfo } from '@deck.gl/core';
import type { ChunkInspectorView } from '@deck.gl-voxel/example-ui';
import {
  type CellMesh,
  cellClipBoundsFromFractions,
  getCellPickingRay,
  getVolumeRegionClipBounds,
  getVoxelVolumeToCommon,
  type NormalizedClipBounds,
  pickCellMesh,
  type VoxelData,
  type VoxelGeometry,
} from '@developmentseed/deck.gl-voxel';
import {
  type GridViewReader,
  type PreparedGrid,
  prepareGridVolume,
  ZarrVoxelLayer,
} from '@developmentseed/deck.gl-voxel-zarr';
import { webgpuAdapter } from '@luma.gl/webgpu';
import { Matrix4 } from '@math.gl/core';
import { Map as MapLibreMap, setWorkerUrl } from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import type { Dataset } from './datasets.js';
import { type ForecastRun, readForecastRuns } from './forecast-runs.js';
import { disposeGribberishDecoder } from './gribberish.js';
import { RemoteSources } from './remote-sources.js';
import type { SliceAxis } from './slice-geometry.js';
import { formatStackedTime } from './time-labels.js';
import { formatElevation, pickVolumeSample, type VolumeSample } from './volume-hover.js';

// Bound decoded source chunks separately from the encoded-byte cache in RemoteSources.
// Large GRIB messages still need temporary decoder memory beyond these cache budgets.
const CHUNK_CACHE_BYTES = 128 * 1024 * 1024;

// Remote weather chunks can take longer than ordinary map tiles. The inspector's
// slow-request mode adds a deliberate delay so it gets twice the normal timeout.
const REQUEST_TIMEOUT_MS = 90_000;
const SLOW_REQUEST_TIMEOUT_MS = REQUEST_TIMEOUT_MS * 2;
const SLOW_REQUEST_DELAY_MS = 600;

// Allow several chunk reads to overlap while keeping the number of large GRIB
// messages waiting for the decoder small. Slow mode leaves more time to inspect them.
const MAX_CHUNK_REQUESTS = 6;
const SLOW_CHUNK_REQUESTS = 2;
const MAP_ANGLE = { pitch: 48, bearing: -12 };

/** Rendering and loading settings controlled by the example UI. */
export interface ViewerSettings {
  readonly dataset: Dataset;

  /** Original init_time index selected by the date picker. Omit to use the dataset's initial run. */
  readonly forecastRunIndex?: number;

  readonly frameIndex: number;
  readonly renderMode: 'volume' | 'isosurface' | 'cells';
  readonly clipBounds: NormalizedClipBounds;
  readonly slicing: boolean;
  readonly isovalue: number;
  readonly density: number;
  readonly exaggeration: number;
  readonly revision: number;
  readonly slowRequests: boolean;
}

/** A sample under the map pointer, placed in browser CSS pixels. */
export interface HoverSample {
  readonly text: string;
  readonly x: number;
  readonly y: number;
}

interface ViewerCallbacks {
  readonly onSource: (frameCount: number) => void;
  readonly onLoad: () => void;
  readonly onLoading: (loading: boolean) => void;
  readonly onError: (error: Error) => void;
  readonly onHover: (sample: HoverSample | undefined) => void;
}

/** Owns one map and deck instance. Settings updates retain them. Dispose releases listeners, reads and GPU resources. */
export class ExampleViewer implements ChunkInspectorView {
  private readonly map: MapLibreMap;
  private readonly deck: Deck<MapView>;
  private view: MapViewState = {
    longitude: -81,
    latitude: 31,
    zoom: 3.5,
    ...MAP_ANGLE,
    position: [0, 0, 0],
    minPitch: 0,
    maxPitch: 175,
    minZoom: 0,
    maxZoom: 18,
  };
  private mapCamera = '';
  private readonly lifetime = new AbortController();
  private readonly remoteSources = new RemoteSources((request) => this.fetch(request));
  private readonly listeners = new Set<() => void>();
  private settings: ViewerSettings | undefined;
  private matrix = new Matrix4();
  private reader: GridViewReader | undefined;
  private frame: VoxelData | undefined;
  private grid: PreparedGrid | undefined;
  private completeFrame: VoxelData | undefined;
  private sourceVersion = 0;
  private disposed = false;

  constructor(
    container: HTMLElement,
    private readonly canvas: HTMLCanvasElement,
    private readonly callbacks: ViewerCallbacks,
  ) {
    setWorkerUrl(workerUrl);
    this.map = new MapLibreMap({
      container,
      style: 'https://tiles.openfreemap.org/styles/positron',
      center: [-81, 31],
      zoom: 3.5,
      ...MAP_ANGLE,
      renderWorldCopies: false,
      // Deck owns the camera, including views wider than one world and positions below the surface.
      transformConstrain: (center, zoom) => ({ center, zoom }),
      maxPitch: 175,
      interactive: false,
      centerClampedToGround: false,
      transformCameraUpdate: () => ({
        zoom: this.view.zoom,
        pitch: this.view.pitch ?? 0,
        bearing: this.view.bearing ?? 0,
      }),
    });

    try {
      this.deck = new Deck({
        canvas,
        // Keep nearby cuts visible and leave room for exaggerated heights in the
        // distance. These are MapView depth-range multipliers rather than meters.
        views: new MapView({ repeat: false, nearZMultiplier: 0.02, farZMultiplier: 4 }),
        viewState: this.view,
        controller: { keyboard: true },
        onViewStateChange: ({ viewState }) => {
          if ('longitude' in viewState && 'latitude' in viewState) {
            this.setView(viewState);
          }
        },
        useDevicePixels: 1,
        deviceProps: {
          type: 'webgpu',
          adapters: [webgpuAdapter],
          createCanvasContext: { alphaMode: 'premultiplied' },
          onError: (error) => this.reportError(error),
        },
        onError: (error) => this.reportError(error),
      });
    } catch (error) {
      this.lifetime.abort();
      this.map.remove();
      throw error;
    }

    canvas.addEventListener('contextmenu', (event) => event.preventDefault(), {
      signal: this.lifetime.signal,
    });
    canvas.addEventListener('pointerleave', this.hideTooltip, { signal: this.lifetime.signal });
    canvas.addEventListener(
      'pointermove',
      (event) => {
        const rect = canvas.getBoundingClientRect();
        const point = { x: event.clientX - rect.left, y: event.clientY - rect.top };
        const settings = this.settings;

        if (
          !settings ||
          settings.renderMode === 'cells' ||
          !this.frame ||
          !this.deck.isInitialized ||
          event.buttons
        ) {
          this.hideTooltip();
          return;
        }
        const viewport = this.deck.getViewports()[0];

        if (!viewport) {
          return;
        }

        const sample = pickVolumeSample(
          this.frame,
          viewport,
          [point.x, point.y],
          this.matrix,
          settings.dataset.transferFunction,
          settings.dataset.valueRange,
          settings.density,
          this.getElevationScale(this.frame),
          this.volumeClipBounds(),
          settings.renderMode === 'isosurface' ? settings.isovalue : undefined,
        );

        this.showSample(sample, event.clientX, event.clientY);
      },
      { signal: this.lifetime.signal },
    );
    window.addEventListener(
      'keydown',
      (event) => {
        if (event.key === 'Escape') {
          this.hideTooltip();
        }
      },
      { signal: this.lifetime.signal },
    );
  }

  /** Applies controls without rebuilding the map or reopening equivalent sources. */
  update(settings: ViewerSettings): void {
    if (this.disposed) {
      return;
    }

    const previous = this.settings;

    if (previous && previous.revision !== settings.revision) {
      this.remoteSources.clear();
    }

    const sourceChanged =
      !previous ||
      previous.dataset.id !== settings.dataset.id ||
      previous.dataset.storeUrl !== settings.dataset.storeUrl ||
      previous.dataset.sourceOptions !== settings.dataset.sourceOptions ||
      previous.revision !== settings.revision;
    const selectionChanged = previous?.forecastRunIndex !== settings.forecastRunIndex;

    this.settings = settings;
    this.hideTooltip();

    if (
      !sourceChanged &&
      !selectionChanged &&
      previous?.renderMode === 'cells' &&
      settings.renderMode !== 'cells' &&
      this.grid
    ) {
      // A style-only mode change does not emit a volume-load callback. Prepare
      // the tooltip's volume through the same public helper the layer uses.
      this.frame = prepareGridVolume(this.grid, {
        ...(this.reader?.volumeElevationScale !== undefined && {
          elevationScale: this.reader.volumeElevationScale,
        }),
        alignToMapGrid: Boolean(settings.dataset.sourceOptions?.adaptive),
        ...(this.reader?.sourceBounds && { sourceBounds: this.reader.sourceBounds }),
        ...(settings.dataset.sourceOptions?.maxCells !== undefined && {
          maxCells: settings.dataset.sourceOptions.maxCells,
        }),
      });
    }

    if (!previous || previous.exaggeration !== settings.exaggeration) {
      this.matrix = new Matrix4().scale([1, 1, settings.exaggeration]);
    }

    if (sourceChanged || selectionChanged) {
      // Do not label samples from the previous run with the newly selected time.
      // The layer can keep displaying that run until new data arrives.
      this.grid = undefined;
      this.frame = undefined;
      this.completeFrame = undefined;
    }

    if (sourceChanged) {
      this.sourceVersion++;
      this.reader = undefined;

      if (!previous || previous.dataset.id !== settings.dataset.id) {
        this.setView({
          ...this.view,
          longitude: settings.dataset.center[0],
          latitude: settings.dataset.center[1],
          position: [0, 0, 0],
          zoom: settings.dataset.zoom,
          pitch: settings.dataset.pitch ?? MAP_ANGLE.pitch,
          bearing: settings.dataset.bearing ?? MAP_ANGLE.bearing,
        });
      }
    }

    this.render();
    this.notify();
  }

  private readonly fetch = async (request: Request): Promise<Response> => {
    if (
      this.settings?.slowRequests &&
      /\/c\/|\/\d+(?:\.\d+)+$/.test(new URL(request.url).pathname)
    ) {
      await new Promise<void>((resolve, reject) => {
        const abort = (): void => {
          clearTimeout(timer);
          request.signal.removeEventListener('abort', abort);
          reject(request.signal.reason);
        };
        const timer = setTimeout(() => {
          request.signal.removeEventListener('abort', abort);
          resolve();
        }, SLOW_REQUEST_DELAY_MS);

        request.signal.addEventListener('abort', abort, { once: true });

        if (request.signal.aborted) {
          abort();
        }
      });
    }

    return globalThis.fetch(request);
  };

  /** Returns the reader's height scale so hover depths and slice labels can be shown in meters. */
  private getElevationScale(geometry: VoxelGeometry | undefined = this.reader?.geometry): number {
    const scale = this.reader?.volumeElevationScale;

    if (scale !== undefined) {
      return scale;
    }

    const vertical = this.grid?.vertical;
    const depth = this.grid?.dimensions[2] ?? 0;
    const spacing =
      vertical?.regular?.spacing ??
      this.settings?.dataset.sourceOptions?.vertical?.spacing ??
      (vertical && depth > 1
        ? ((vertical.centers[depth - 1] ?? 0) - (vertical.centers[0] ?? 0)) / (depth - 1)
        : undefined);

    return spacing && geometry?.spacing ? geometry.spacing[2] / spacing : 1;
  }

  private volumeClipBounds(): NormalizedClipBounds {
    const bounds = this.settings?.clipBounds ?? [0, 0, 0, 1, 1, 1];
    const geometry = this.reader?.geometry;
    const volume = this.frame;

    if (!geometry || !volume || !this.settings?.dataset.sourceOptions?.adaptive) {
      return bounds;
    }

    return getVolumeRegionClipBounds(bounds, geometry, volume);
  }

  private readonly pickCell = (info: PickingInfo<{ mesh: CellMesh; runIndex: number }>): void => {
    const settings = this.settings;
    const viewport = this.deck.isInitialized ? this.deck.getViewports()[0] : undefined;
    const ray = viewport && getCellPickingRay(viewport, [info.x, info.y]);
    const hit =
      settings && ray && info.object
        ? pickCellMesh(
            info.object.mesh,
            ray,
            settings.exaggeration,
            undefined,
            this.cellClipBounds(),
          )
        : undefined;

    this.showSample(
      hit ? { value: hit.value, elevationMeters: hit.physicalZ } : undefined,
      info.x,
      info.y,
    );
  };

  private cellClipBounds() {
    const settings = this.settings;

    if (!settings) {
      return undefined;
    }

    const geometry = this.reader?.geometry;
    const scale = this.getElevationScale();
    const hasSlice = settings.clipBounds.some((value, index) => value !== (index < 3 ? 0 : 1));

    return geometry && hasSlice
      ? cellClipBoundsFromFractions(
          {
            dimensions: geometry.dimensions,
            origin: [
              geometry.origin?.[0] ?? 0,
              geometry.origin?.[1] ?? 0,
              (geometry.origin?.[2] ?? 0) / scale,
            ],
            spacing: [
              geometry.spacing?.[0] ?? 1,
              geometry.spacing?.[1] ?? 1,
              (geometry.spacing?.[2] ?? 1) / scale,
            ],
          },
          settings.clipBounds,
        )
      : undefined;
  }

  private showSample(sample: VolumeSample | undefined, x: number, y: number): void {
    const dataset = this.settings?.dataset;
    this.callbacks.onHover(
      sample && dataset
        ? {
            text: `${dataset.valueLabel} ${dataset.formatValue(sample.value)} - ${
              dataset.stackedTime
                ? formatStackedTime(dataset.stackedTime, sample.elevationMeters)
                : formatElevation(sample.elevationMeters, dataset.subsurface)
            }`,
            x,
            y,
          }
        : undefined,
    );
  }

  private render(): void {
    const settings = this.settings;

    if (!settings || this.disposed) {
      return;
    }

    const { dataset } = settings;
    const sourceVersion = this.sourceVersion;
    const isCurrentSource = (): boolean => !this.disposed && this.sourceVersion === sourceVersion;
    const physicalClipBounds = this.cellClipBounds();
    const layerProps = {
      id: `${dataset.id}-${sourceVersion}`,
      source: this.remoteSources.get(dataset.storeUrl),
      ...(dataset.sourceOptions && { sourceOptions: dataset.sourceOptions }),
      // Run selection is a read change rather than a new source. Keep the reader
      // and its decoded chunks when the user switches dates or UTC runs.
      ...(dataset.forecastRuns &&
        settings.forecastRunIndex !== undefined && {
          selection: { [dataset.forecastRuns.dimension]: settings.forecastRunIndex },
        }),
      frameIndex: dataset.frameSelection
        ? dataset.frameSelection.start + settings.frameIndex * dataset.frameSelection.step
        : settings.frameIndex,
      maxCacheBytes: CHUNK_CACHE_BYTES,
      maxRequests: settings.slowRequests ? SLOW_CHUNK_REQUESTS : MAX_CHUNK_REQUESTS,
      requestTimeout: settings.slowRequests ? SLOW_REQUEST_TIMEOUT_MS : REQUEST_TIMEOUT_MS,
      valueRange: dataset.valueRange,
      onSourceLoad: (reader: GridViewReader) => {
        if (isCurrentSource()) {
          this.reader = reader;
          const selection = dataset.frameSelection;
          const frameCount = selection
            ? Math.min(
                selection.count,
                Math.max(
                  0,
                  Math.floor((reader.frameCount - 1 - selection.start) / selection.step) + 1,
                ),
              )
            : reader.frameCount;
          this.callbacks.onSource(frameCount);
          this.notify();
        }
      },
      onGridProgress: (grid: PreparedGrid) => {
        if (isCurrentSource()) {
          this.grid = grid;
          this.notify();
        }
      },
      onGridLoad: (grid: PreparedGrid) => {
        if (isCurrentSource()) {
          this.grid = grid;
          this.callbacks.onLoad();
          this.notify();
        }
      },
      onVolumeProgress: (volume: VoxelData) => {
        if (isCurrentSource()) {
          this.frame = volume;
          this.render();
        }
      },
      onVolumeLoad: (volume: VoxelData) => {
        if (isCurrentSource()) {
          this.frame = volume;
          this.completeFrame = volume;
          this.render();
        }
      },
      onLoadStateChange: (loading: boolean) => {
        if (isCurrentSource()) {
          this.callbacks.onLoading(loading);
        }
      },
      onError: (error: Error) => {
        if (isCurrentSource()) {
          this.frame = this.completeFrame;
          this.callbacks.onError(error);
          this.render();
        }
        return true;
      },
    };
    this.deck.setProps({
      layers: [
        settings.renderMode === 'cells'
          ? new ZarrVoxelLayer({
              ...layerProps,
              renderMode: 'cells',
              onHover: this.pickCell,
              exaggeration: settings.exaggeration,
              palette: dataset.transferFunction,
              ...(physicalClipBounds && { physicalClipBounds }),
            })
          : new ZarrVoxelLayer({
              ...layerProps,
              renderMode: settings.renderMode,
              modelMatrix: this.matrix,
              isovalue: settings.isovalue,
              density: settings.density,
              colorBy: dataset.colorBy,
              transferFunction: dataset.transferFunction,
              opacityUnitDistance: Math.abs(this.frame?.spacing?.[2] ?? 1),
              // Slice controls draw the full source extent. The prepared texture has cropped bounds.
              showBounds: !settings.slicing,
              clipBounds: settings.clipBounds,
            }),
      ],
    });
    this.hideTooltip();
  }

  /** Current geographic camera, including its target elevation in displayed meters. */
  getView(): MapViewState {
    return { ...this.view };
  }

  /** Moves the shared Deck camera without clamping it to the map surface. */
  setView(view: MapViewState): void {
    this.view = { ...view };
    this.hideTooltip();
    this.deck.setProps({ viewState: this.view });
    const key = [
      view.longitude,
      view.latitude,
      view.zoom,
      view.pitch,
      view.bearing,
      view.position?.[2],
    ].join(',');

    if (key !== this.mapCamera) {
      this.mapCamera = key;
      this.map.jumpTo({
        center: [view.longitude, view.latitude],
        zoom: view.zoom,
        pitch: view.pitch ?? 0,
        bearing: view.bearing ?? 0,
        elevation: view.position?.[2] ?? 0,
      });
    }

    this.notify();
  }

  /** Restores the dataset's starting camera above the surface. */
  resetView(): void {
    const dataset = this.settings?.dataset;

    if (dataset) {
      this.setView({
        ...this.view,
        longitude: dataset.center[0],
        latitude: dataset.center[1],
        zoom: dataset.zoom,
        pitch: dataset.pitch ?? MAP_ANGLE.pitch,
        bearing: dataset.bearing ?? MAP_ANGLE.bearing,
        position: [0, 0, 0],
      });
    }
  }

  private readonly hideTooltip = (): void => {
    if (!this.disposed) {
      this.callbacks.onHover(undefined);
    }
  };

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  private reportError(error: Error): void {
    if (!this.disposed) {
      this.callbacks.onError(error);
    }
  }

  /** Reads available runs through the same opened store and byte cache as the displayed data. */
  async readForecastRuns(dataset: Dataset): Promise<readonly ForecastRun[]> {
    const coordinate = dataset.forecastRuns?.coordinate;

    if (!coordinate) {
      return [];
    }

    const store = await this.remoteSources.get(dataset.storeUrl)();

    return readForecastRuns(store, coordinate, this.lifetime.signal);
  }

  /** Current reader, including its optional read-only chunk diagnostics. */
  getReader(): GridViewReader | undefined {
    return this.reader;
  }

  /** Formats a cut as geographic coordinates or elevation or stacked forecast time. */
  getSliceLabel(axis: SliceAxis, fraction: number): string {
    const geometry = this.reader?.geometry;
    const viewport = this.deck.isInitialized ? this.deck.getViewports()[0] : undefined;

    if (!geometry?.origin || !geometry.spacing || !viewport) {
      return '';
    }

    const position = geometry.origin.map(
      (origin, index) =>
        origin +
        (geometry.spacing?.[index] ?? 1) *
          (geometry.dimensions[index] ?? 1) *
          (index === axis ? fraction : 0.5),
    );
    if (axis === 2) {
      const meters = (position[2] ?? 0) / this.getElevationScale();
      const dataset = this.settings?.dataset;

      return dataset?.stackedTime
        ? formatStackedTime(dataset.stackedTime, meters)
        : formatElevation(meters, dataset?.subsurface);
    }

    const geographic = viewport.unprojectFlat([position[0] ?? 0, position[1] ?? 0]);
    const coordinate = geographic[axis];

    return `${Math.abs(coordinate).toFixed(2)}° ${axis === 0 ? (coordinate < 0 ? 'W' : 'E') : coordinate < 0 ? 'S' : 'N'}`;
  }

  /** Uses the renderer's camera, geometry and display transform for outlines. */
  getVolumeToClip(geometry: VoxelGeometry): readonly number[] | undefined {
    const viewport = this.deck.isInitialized ? this.deck.getViewports()[0] : undefined;
    return viewport
      ? new Matrix4(viewport.viewProjectionMatrix).multiplyRight(
          getVoxelVolumeToCommon({ volume: geometry, modelMatrix: this.matrix }, viewport),
        )
      : undefined;
  }

  /** Preserves the displayed volume's proportions in the camera overview. */
  getVolumeToCommon(geometry: VoxelGeometry): readonly number[] | undefined {
    const viewport = this.deck.isInitialized ? this.deck.getViewports()[0] : undefined;
    return viewport
      ? getVoxelVolumeToCommon({ volume: geometry, modelMatrix: this.matrix }, viewport)
      : undefined;
  }

  /** View bounds in browser CSS pixels, including the canvas offset. */
  getViewport() {
    const viewport = this.deck.isInitialized ? this.deck.getViewports()[0] : undefined;
    const bounds = this.canvas.getBoundingClientRect();
    return viewport
      ? {
          x: bounds.left + viewport.x,
          y: bounds.top + viewport.y,
          width: viewport.width,
          height: viewport.height,
        }
      : undefined;
  }

  /** Subscribes to camera and data changes. Call the returned function to stop updates. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Cancels active reads and releases the map, deck and example event listeners. Safe to call twice. */
  dispose(): void {
    if (this.disposed) {
      return;
    }

    this.disposed = true;
    this.lifetime.abort();
    this.listeners.clear();
    this.deck.finalize();
    this.remoteSources.dispose();
    disposeGribberishDecoder();
    this.map.remove();
    this.reader = undefined;
    this.frame = undefined;
    this.grid = undefined;
    this.completeFrame = undefined;
  }
}

import { Deck, MapView, type MapViewState } from '@deck.gl/core';
import type { ChunkInspectorView } from '@deck.gl-voxel/example-ui';
import { webgpuAdapter } from '@luma.gl/webgpu';
import { Matrix4 } from '@math.gl/core';
import {
  getVolumeRegionClipBounds,
  getVoxelVolumeToCommon,
  type NormalizedClipBounds,
  type VoxelData,
  type VoxelGeometry,
} from 'deck.gl-voxel';
import { type GridReader, type GridViewReader, ZarrVoxelLayer } from 'deck.gl-voxel-zarr';
import { Map as MapLibreMap, setWorkerUrl } from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import {
  FORECAST_COUNT,
  FORECAST_LAYER_HEIGHT_METERS,
  type ForecastField,
  forecastTime,
  forecastTimeFormat,
  STORE_URL,
  sourceOptions,
  transferFunction,
  valueRange,
} from './datasets.js';
import { openForecastReader } from './forecast-reader.js';
import { pickVolumeSample } from './volume-hover.js';

/** Interactive settings retain the map, source chunks and uploaded volume when possible. */
export interface ViewerSettings {
  readonly field: ForecastField;
  readonly density: number;
  readonly exaggeration: number;
  readonly through: number;
  readonly revision: number;
  readonly range: readonly [number, number] | undefined;
}

export interface RenderStats {
  readonly fps: number;
  readonly width: number;
  readonly height: number;
  readonly samples: number;
}

/** Forecast value and timestamp under the pointer, positioned in browser CSS pixels. */
export interface HoverSample {
  readonly text: string;
  readonly x: number;
  readonly y: number;
}

interface Callbacks {
  readonly onLoading: (loading: boolean) => void;
  readonly onError: (error: Error) => void;
  readonly onRange: (range: readonly [number, number]) => void;
  readonly onStats: (stats: RenderStats) => void;
  readonly onHover: (sample: HoverSample | undefined) => void;
}

/** Holds up to two original decoded S3 chunks, each about 129 MB. Prepared grids are separate. */
const CACHE_BYTES = 256 * 1024 * 1024;

/** Limits simultaneous allocation of the original large chunks during decoding. */
const MAX_CONCURRENT_CHUNK_READS = 2;

/** Allows slow S3 chunk transfers before the layer cancels a source read. */
const SOURCE_READ_TIMEOUT_MS = 120_000;

/** Gaps longer than this start a new movement measurement instead of counting idle time. */
const MOVEMENT_PAUSE_MS = 250;

/** Report moving-frame FPS once per second. */
const FPS_REPORT_INTERVAL_MS = 1000;
const formatValue = new Intl.NumberFormat('en', { maximumSignificantDigits: 4 });

/** Owns the shared Deck camera, MapLibre basemap and Zarr layer; dispose releases all owned resources. */
export class ForecastViewer implements ChunkInspectorView {
  private readonly map: MapLibreMap;
  private readonly deck: Deck<MapView>;
  private readonly listeners = new Set<() => void>();
  private readonly lifetime = new AbortController();
  private reader: GridViewReader | undefined;
  private sourceReader: GridReader | undefined;
  /** Changes for a new field or reload; its identity keeps callbacks from an old source out of the UI. */
  private openSource: ((signal: AbortSignal) => Promise<GridReader>) | undefined;

  /** Borrows the immutable displayed grid for CPU picking; no additional values array is allocated. */
  private volume: VoxelData | undefined;

  /** Restores picking to the completed display if a later camera read fails. */
  private completedVolume: VoxelData | undefined;
  private settings: ViewerSettings | undefined;
  private colorRamp: Uint8Array = new Uint8Array();
  private modelMatrix = new Matrix4();
  private disposed = false;
  private estimatedRange = false;
  private frameStart = 0;
  private lastFrame = 0;
  private frames = 0;
  private camera: MapViewState = {
    longitude: -60,
    latitude: -30,
    zoom: 2.6,
    pitch: 60,
    bearing: -20,
    minZoom: 0,
    maxZoom: 18,
    minPitch: 0,
    maxPitch: 175,
    position: [0, 0, 0],
  };

  constructor(
    container: HTMLElement,
    private readonly canvas: HTMLCanvasElement,
    private readonly callbacks: Callbacks,
  ) {
    if (!STORE_URL) {
      throw new Error('Set VITE_ZARR_URL in examples/terrahydro/.env.local to a Zarr store URL.');
    }

    setWorkerUrl(workerUrl);
    this.map = new MapLibreMap({
      container,
      style: 'https://tiles.openfreemap.org/styles/positron',
      center: [this.camera.longitude, this.camera.latitude],
      zoom: this.camera.zoom,
      pitch: this.camera.pitch ?? 0,
      bearing: this.camera.bearing ?? 0,
      interactive: false,
      renderWorldCopies: false,
      centerClampedToGround: false,
      maxPitch: 175,
      transformConstrain: (center, zoom) => ({ center, zoom }),
      transformCameraUpdate: () => ({
        zoom: this.camera.zoom,
        pitch: this.camera.pitch ?? 0,
        bearing: this.camera.bearing ?? 0,
      }),
    });
    try {
      this.deck = new Deck({
        canvas,
        views: new MapView({ repeat: false, nearZMultiplier: 0.02, farZMultiplier: 4 }),
        viewState: this.camera,
        controller: { keyboard: true },
        useDevicePixels: 1,
        deviceProps: {
          type: 'webgpu',
          adapters: [webgpuAdapter],
          optionalFeatures: ['float32-filterable'],
          createCanvasContext: { alphaMode: 'premultiplied' },
        },
        onViewStateChange: ({ viewState }) => {
          if ('longitude' in viewState && 'latitude' in viewState) {
            this.setView(viewState);
          }
        },
        onAfterRender: () => this.recordFrame(),
        onResize: () => this.reportStats(0),
        onError: (error) => this.reportError(error),
      });
    } catch (error) {
      this.map.remove();
      throw error;
    }
    this.map.on('error', (event) => this.reportError(new Error(event.error.message)));
    canvas.addEventListener('contextmenu', (event) => event.preventDefault(), {
      signal: this.lifetime.signal,
    });
    canvas.addEventListener('pointermove', this.pickVolume, { signal: this.lifetime.signal });
    canvas.addEventListener('pointerleave', this.hideTooltip, { signal: this.lifetime.signal });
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

  /** Reuses the loaded source for display controls; changing the field or reload revision clears its cache. */
  update(settings: ViewerSettings): void {
    if (this.disposed) {
      return;
    }
    const previous = this.settings;
    this.settings = settings;
    this.hideTooltip();
    if (!previous || previous.field !== settings.field || previous.revision !== settings.revision) {
      this.sourceReader?.dispose();
      this.sourceReader = undefined;
      this.colorRamp = transferFunction(settings.field);
      this.reader = undefined;
      this.volume = undefined;
      this.completedVolume = undefined;
      this.estimatedRange = false;
      const options = sourceOptions(settings.field);
      const openSource = async (signal: AbortSignal): Promise<GridReader> => {
        const source = await openForecastReader(STORE_URL, {
          ...options,
          maxCacheBytes: CACHE_BYTES,
          maxRequests: MAX_CONCURRENT_CHUNK_READS,
          signal,
        });

        if (this.disposed || this.openSource !== openSource || signal.aborted) {
          source.dispose();
          throw signal.reason ?? new DOMException('Forecast source replaced.', 'AbortError');
        }

        this.sourceReader = source;
        return source;
      };
      this.openSource = openSource;
    }
    if (!this.openSource) {
      return;
    }

    this.modelMatrix = new Matrix4().scale([1, 1, settings.exaggeration]);
    const openSource = this.openSource;
    const isCurrentSource = () => !this.disposed && this.openSource === openSource;
    this.deck.setProps({
      layers: [
        new ZarrVoxelLayer({
          id: `terrahydro-${settings.field.id}-${settings.revision}`,
          source: openSource,
          requestTimeout: SOURCE_READ_TIMEOUT_MS,
          renderMode: 'volume',
          modelMatrix: this.modelMatrix,
          valueRange: settings.range ?? [0, 1],
          transferFunction: this.colorRamp,
          density: settings.density,
          showBounds: true,
          clipBounds: [0, 0, 0, 1, 1, (settings.through + 1) / FORECAST_COUNT],
          onSourceLoad: (reader) => {
            if (isCurrentSource()) {
              this.reader = reader;
              this.notify();
            }
          },
          onGridLoad: (grid) => {
            if (!isCurrentSource() || this.estimatedRange) {
              return;
            }
            const range = valueRange(grid.values, settings.field.diverging);
            if (range) {
              this.estimatedRange = true;
              this.callbacks.onRange(range);
            }
          },
          onVolumeLoad: (volume) => {
            if (isCurrentSource()) {
              this.volume = volume;
              this.completedVolume = volume;
              this.reportStats(0);
            }
          },
          onVolumeProgress: (volume) => {
            if (isCurrentSource()) {
              this.volume = volume;
              this.hideTooltip();
            }
          },
          onLoadStateChange: (loading) => {
            if (isCurrentSource()) {
              this.callbacks.onLoading(loading);
            }
          },
          onError: (error) => {
            if (isCurrentSource()) {
              this.volume = this.completedVolume;
              this.hideTooltip();
              this.reportError(error);
            }
            return true;
          },
        }),
      ],
    });
    this.notify();
  }

  /** Converts source-wide forecast clipping to the cropped volume's local coordinates for picking. */
  private volumeClipBounds(): NormalizedClipBounds {
    const bounds: NormalizedClipBounds = [
      0,
      0,
      0,
      1,
      1,
      ((this.settings?.through ?? FORECAST_COUNT - 1) + 1) / FORECAST_COUNT,
    ];
    const geometry = this.reader?.geometry;

    return geometry && this.volume
      ? getVolumeRegionClipBounds(bounds, geometry, this.volume)
      : bounds;
  }

  /** Uses the displayed grid and camera; height identifies a forecast interval rather than an altitude. */
  private readonly pickVolume = (event: PointerEvent): void => {
    const settings = this.settings;
    const volume = this.volume;
    const viewport = this.deck.isInitialized ? this.deck.getViewports()[0] : undefined;
    const scale = this.reader?.volumeElevationScale;

    if (!settings || !volume || !viewport || event.buttons) {
      this.hideTooltip();
      return;
    }

    const bounds = this.canvas.getBoundingClientRect();
    const sample = pickVolumeSample(
      volume,
      viewport,
      [event.clientX - bounds.left, event.clientY - bounds.top],
      this.modelMatrix,
      this.colorRamp,
      settings.range ?? [0, 1],
      settings.density,
      scale ?? (volume.spacing?.[2] ?? 1) / FORECAST_LAYER_HEIGHT_METERS,
      this.volumeClipBounds(),
    );

    if (!sample) {
      this.hideTooltip();
      return;
    }

    const forecastIndex = Math.max(
      0,
      Math.min(
        FORECAST_COUNT - 1,
        Math.floor(sample.elevationMeters / FORECAST_LAYER_HEIGHT_METERS),
      ),
    );

    this.callbacks.onHover({
      text: `${settings.field.label}: ${formatValue.format(sample.value)} ${settings.field.unit} - ${forecastTimeFormat.format(forecastTime(forecastIndex))}`,
      x: event.clientX,
      y: event.clientY,
    });
  };

  private readonly hideTooltip = (): void => {
    if (!this.disposed) {
      this.callbacks.onHover(undefined);
    }
  };

  private recordFrame(): void {
    const now = performance.now();
    if (now - this.lastFrame > MOVEMENT_PAUSE_MS) {
      this.frameStart = now;
      this.frames = 0;
    }
    this.lastFrame = now;
    this.frames++;
    if (now - this.frameStart >= FPS_REPORT_INTERVAL_MS) {
      this.reportStats(((this.frames - 1) * FPS_REPORT_INTERVAL_MS) / (now - this.frameStart));
      this.frameStart = now;
      this.frames = 0;
    }
  }

  private reportStats(fps: number): void {
    this.callbacks.onStats({
      fps,
      width: this.canvas.width,
      height: this.canvas.height,
      samples: this.completedVolume?.values.length ?? 0,
    });
  }

  private reportError(error: Error): void {
    if (!this.disposed) {
      this.callbacks.onError(error);
    }
  }

  /** Moves both the Deck camera and its noninteractive basemap. */
  setView(camera: MapViewState): void {
    this.hideTooltip();
    this.camera = { ...camera };
    this.deck.setProps({ viewState: this.camera });
    this.map.jumpTo({
      center: [camera.longitude, camera.latitude],
      zoom: camera.zoom,
      pitch: camera.pitch ?? 0,
      bearing: camera.bearing ?? 0,
      elevation: camera.position?.[2] ?? 0,
    });
    this.notify();
  }

  /** Returns the reader used by the current layer, including loading and cache diagnostics. */
  getReader(): GridViewReader | undefined {
    return this.reader;
  }

  /** Uses the renderer's display transform for the inspector's proportions and outlines. */
  getVolumeToCommon(geometry: VoxelGeometry): readonly number[] | undefined {
    const viewport = this.deck.isInitialized ? this.deck.getViewports()[0] : undefined;
    return viewport
      ? getVoxelVolumeToCommon({ volume: geometry, modelMatrix: this.modelMatrix }, viewport)
      : undefined;
  }

  /** Projects the inspector through the same camera and geometry as the displayed volume. */
  getVolumeToClip(geometry: VoxelGeometry): readonly number[] | undefined {
    const viewport = this.deck.isInitialized ? this.deck.getViewports()[0] : undefined;
    const common = this.getVolumeToCommon(geometry);
    return viewport && common
      ? new Matrix4(viewport.viewProjectionMatrix).multiplyRight(common)
      : undefined;
  }

  /** View bounds in CSS pixels, including the canvas offset. */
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

  /** Subscribes to camera and display changes; the returned function unsubscribes. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  /** Cancels reads and releases the map and GPU resources. Safe to call twice. */
  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.lifetime.abort();
    this.listeners.clear();
    this.deck.finalize();
    this.map.remove();
    this.reader = undefined;
    this.sourceReader?.dispose();
    this.sourceReader = undefined;
    this.volume = undefined;
    this.completedVolume = undefined;
  }
}

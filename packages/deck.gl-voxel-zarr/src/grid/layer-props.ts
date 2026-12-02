import type { RaymarchVoxelLayerProps, VoxelCellLayerProps, VoxelData } from 'deck.gl-voxel';
import type { ZarrFetch, ZarrLoadOptions } from '../deck/zarr-request.js';
import type { ZarrStoreInput } from '../storage/types.js';
import type { VolumeReader, VolumeReaderLimits } from '../volume/types.js';
import type { GridReader } from './reader.js';
import type { ZarrGridReaderOptions } from './source-options.js';
import type { PreparedGrid } from './types.js';

/** Options for openZarrGridViewReader. The layer owns cancellation of metadata and frame reads. */
export type ZarrGridSourceOptions = Omit<
  ZarrGridReaderOptions,
  'signal' | 'fetch' | 'maxCacheBytes' | 'maxRequests'
>;

/** Field options retained under the existing volume API name. */
export type ZarrVolumeSourceOptions = ZarrGridSourceOptions;

/** Render settings for a volume input. Equivalent sourceOptions preserve the opened reader. */
export type VolumeLoadingLayerProps = Omit<
  RaymarchVoxelLayerProps,
  'volume' | 'fetch' | 'loadOptions'
> & {
  /**
   * HTTP(S) store root or a function that opens a custom field
   * The layer supplies a cancellation signal and cache limits.
   * An opened GridReader remains caller-owned and can be shared across views.
   */
  source:
    | ZarrStoreInput
    | GridReader
    | ((
        signal: AbortSignal,
        context: VolumeReaderLimits,
      ) => Promise<ZarrStoreInput | GridReader | VolumeReader>);
  /**
   * Selection passed to openZarrGridViewReader. Omit field when the store has only one field
   * Custom openers receive only its maxCells fallback through their context.
   * An opened GridReader retains its own field options and budgets.
   */
  sourceOptions?: ZarrGridSourceOptions;
  /**
   * Maximum cells per grid, also passed to custom openers
   * Takes precedence over sourceOptions.maxCells when supplied
   * Grid copies, readiness flags and cached chunks use additional memory
   * @default sourceOptions.maxCells or DEFAULT_MAX_CELLS
   */
  maxCells?: number;
  /** URL-source request hook. Return a raw Response and preserve context.request when rewriting URLs. Custom source openers own their transport. */
  fetch?: ZarrFetch;
  /** URL-source HTTP settings. Supports core.fetch and the legacy fetch alias. Supply a new object when settings change. */
  loadOptions?: ZarrLoadOptions;
  /**
   * Zero-based time index. Use zero for a field with no time axis.
   * @default 0
   */
  frameIndex?: number;
  /** Fixed run or member indices. Changes reuse opened metadata and native caches. */
  selection?: Readonly<Record<number, number>>;
  /** Shared prepared samples before renderer geometry. Treat arrays as read-only. */
  onGridLoad?: (grid: PreparedGrid) => void;
  /** Partial source readiness for the current selection. */
  onGridProgress?: (grid: PreparedGrid) => void;
  /**
   * Preload the next two frames for the current view
   * Without camera reads, also preload the remaining frames
   * Reads share the cache and turning this off cancels background work
   * @default false
   */
  preload?: boolean;
  /**
   * Byte limit for cached decoded data
   * Displayed grids, pending reads and GPU resources are outside this limit
   * Removes the least recently used chunks, or whole frames when camera reads are unavailable
   * @default 67108864
   */
  maxCacheBytes?: number;
  /**
   * Timeout in milliseconds for opening or reading a frame. Zero disables the timeout.
   * @default 0
   */
  requestTimeout?: number;
  /**
   * Maximum number of chunk or whole-frame reads running at once
   * Custom openers receive this limit in their context
   * @default 6
   */
  maxRequests?: number;
  /**
   * Wait this many milliseconds after camera movement before starting a read
   * Frame changes load immediately
   * @default 80
   */
  debounceTime?: number;
  /**
   * Receives partial grids while loading is true
   * Unloaded cells are NaN
   * The reader may cache this grid, so treat its values as read-only
   */
  onVolumeProgress?: (volume: VoxelData) => void;
  /** Reports metadata readiness. The layer retains ownership of pending reads. */
  onSourceLoad?: (reader: VolumeReader) => void;
  /**
   * Receives a completed view or frame
   * Camera changes can call this again for the same frame
   * The reader may cache this grid, so treat its values as read-only
   */
  onVolumeLoad?: (volume: VoxelData) => void;
  /** Reports current-frame loading and initial playback buffering, including failures returning to idle. */
  onLoadStateChange?: (loading: boolean) => void;
};

/** Cells share field selection and loading with volume while retaining their own display settings. */
export type GridCellLoadingLayerProps = Omit<
  VolumeLoadingLayerProps,
  'renderMode' | 'palette' | 'mesh' | 'volume' | 'physicalClipBounds' | 'clipBounds'
> &
  Pick<VoxelCellLayerProps, 'palette' | 'exaggeration' | 'visibleBins' | 'physicalClipBounds'> & {
    renderMode: 'cells';
  };

/** One opened field with mode-specific renderer settings. */
export type GridLoadingLayerProps = VolumeLoadingLayerProps | GridCellLoadingLayerProps;

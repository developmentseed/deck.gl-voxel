import { CompositeLayer, type UpdateParameters, type Viewport } from '@deck.gl/core';
import { type VoxelCellLayerProps, VoxelLayer } from 'deck.gl-voxel';
import { equalFieldSelection, equalOptions } from '../deck/prop-comparison.js';
import type { ZarrFetch, ZarrLoadOptions } from '../deck/zarr-request.js';
import { createZarrTransport } from '../deck/zarr-request.js';
import type { ZarrStoreInput } from '../storage/types.js';
import { openZarrCellReader } from './open.js';
import type { CellReader } from './reader.js';
import type { ZarrCellReaderOptions } from './types.js';

type SourceOptions<T> = T extends unknown
  ? Omit<T, 'binCount' | 'valueRange' | 'signal' | 'fetch' | 'maxCacheBytes' | 'maxRequests'>
  : never;

/** Selects supported GeoZarr cell fields. Opened stores retain their own transport. */
export type ZarrCellSourceOptions = SourceOptions<ZarrCellReaderOptions>;

/** A URL, opened readable store, or cancellable opener such as IcechunkStore.open. */
export type ZarrCellSourceInput =
  ZarrStoreInput | ((signal: AbortSignal) => Promise<ZarrStoreInput>);

/** Opaque cell inputs and display settings, with loading and disposal owned by the layer. */
export type CellLoadingLayerProps = Omit<VoxelCellLayerProps, 'mesh' | 'fetch' | 'loadOptions'> & {
  source: ZarrCellSourceInput;
  sourceOptions: ZarrCellSourceOptions;
  /** Values mapped to the first and last palette bins. @default [0, 1] */
  valueRange?: readonly [number, number];
  /** Displayed fields. Omit to display every configured field. */
  selectedFields?: ReadonlySet<string>;
  /** Decoded CPU cache budget. @default 201326592 */
  maxCacheBytes?: number;
  /** Concurrent logical chunk reads. @default 6 */
  maxRequests?: number;
  fetch?: ZarrFetch;
  loadOptions?: ZarrLoadOptions;
  /** Borrows the reader for inspection. Callers must not dispose it or update its view. */
  onSourceLoad?: (reader: CellReader) => void;
  /** Batched progress for UI, picking and diagnostics. The layer retains ownership. */
  onSourceUpdate?: (reader: CellReader) => void;
};

interface Lifecycle {
  opening: AbortController | undefined;
  reader: CellReader | undefined;
  unsubscribe: (() => void) | undefined;
}

/** Owns cell loading and subscriptions while mesh sublayers own their GPU resources. */
export class CellLoadingLayer extends CompositeLayer<CellLoadingLayerProps> {
  static override layerName = 'ZarrCollectionLayer';
  static override defaultProps = {
    sourceOptions: { type: 'object', value: undefined, equal: equalOptions },
    selectedFields: { type: 'object', value: undefined, equal: equalFieldSelection },
    valueRange: { type: 'array', value: [0, 1], compare: true },
    physicalClipBounds: { type: 'array', value: undefined, optional: true, compare: true },
  };

  declare state: { lifecycle: Lifecycle; revision: number };

  private get current(): CellLoadingLayer {
    const current = this.getCurrentLayer();
    return current instanceof CellLoadingLayer ? current : this;
  }

  override initializeState(): void {
    this.setState({
      lifecycle: { opening: undefined, reader: undefined, unsubscribe: undefined },
      revision: 0,
    });
  }

  override get isLoaded(): boolean {
    const stats = this.state?.lifecycle.reader?.getStats();
    return super.isLoaded && Boolean(stats && !stats.activeTileLoads && !stats.pendingTileCount);
  }

  override shouldUpdateState(params: UpdateParameters<this>): boolean {
    return super.shouldUpdateState(params) || Boolean(params.changeFlags.viewportChanged);
  }

  override updateState({ props, oldProps, changeFlags }: UpdateParameters<this>): void {
    const lifecycle = this.state.lifecycle;
    const sourceChanged =
      !lifecycle.opening ||
      props.source !== oldProps.source ||
      !equalOptions(props.sourceOptions, oldProps.sourceOptions) ||
      props.palette.length !== oldProps.palette?.length ||
      !equalOptions(props.valueRange, oldProps.valueRange) ||
      props.fetch !== oldProps.fetch ||
      !equalOptions(props.loadOptions, oldProps.loadOptions) ||
      props.maxCacheBytes !== oldProps.maxCacheBytes ||
      props.maxRequests !== oldProps.maxRequests;
    if (sourceChanged) {
      this.closeReader();
      const opening = new AbortController();
      lifecycle.opening = opening;
      void this.openCurrentReader(opening);
    } else if (
      changeFlags?.viewportChanged ||
      props.visible !== oldProps.visible ||
      props.exaggeration !== oldProps.exaggeration ||
      !equalFieldSelection(props.selectedFields, oldProps.selectedFields)
    ) {
      this.updateReader();
    }
  }

  /** Opens one reader while the layer retains its cancellation and disposal ownership. */
  protected openReader(input: ZarrStoreInput, options: ZarrCellReaderOptions): Promise<CellReader> {
    return openZarrCellReader(input, options);
  }

  private async openCurrentReader(opening: AbortController): Promise<void> {
    const { signal } = opening;
    const props = this.props;
    const lifecycle = this.state.lifecycle;
    let reader: CellReader | undefined;
    try {
      signal.throwIfAborted();
      const input = typeof props.source === 'function' ? await props.source(signal) : props.source;
      signal.throwIfAborted();
      reader = await this.openReader(input, {
        ...props.sourceOptions,
        binCount: props.palette.length / 4,
        valueRange: props.valueRange ?? [0, 1],
        signal,
        ...(typeof input === 'string'
          ? { fetch: createZarrTransport(this.parent ?? this, props.fetch, props.loadOptions) }
          : {}),
        ...(props.maxCacheBytes !== undefined ? { maxCacheBytes: props.maxCacheBytes } : {}),
        ...(props.maxRequests !== undefined ? { maxRequests: props.maxRequests } : {}),
      });
      if (signal.aborted) {
        reader.dispose();
        return;
      }
      const openedReader = reader;
      lifecycle.reader = openedReader;
      openedReader.setPaused(this.current.props.visible === false);
      lifecycle.unsubscribe = openedReader.subscribe(() => {
        if (signal.aborted) {
          return;
        }
        const current = this.current;
        current.setState({ revision: current.state.revision + 1 });
        current.props.onSourceUpdate?.(openedReader);
      });
      const current = this.current;
      current.props.onSourceLoad?.(openedReader);
      current.updateReader();
      current.setState({ revision: current.state.revision + 1 });
      current.props.onSourceUpdate?.(openedReader);
    } catch (error: unknown) {
      if (reader && lifecycle.reader !== reader) {
        reader.dispose();
      }
      if (!signal.aborted) {
        this.current.raiseError(
          error instanceof Error ? error : new Error(String(error)),
          'opening GeoZarr collection',
        );
      }
    }
  }

  /** Hidden layers keep an old activated view, so ask Deck for the current version of that view. */
  private viewport(): Viewport | undefined {
    const active = this.context.viewport;
    return (
      this.context.deck?.getViewports().find((viewport) => viewport.id === active?.id) ?? active
    );
  }

  /** Updates the retained selection before resuming, so a hidden pan cannot fetch its old view. */
  private updateReader(): void {
    const reader = this.state.lifecycle.reader;
    if (!reader) {
      return;
    }
    const hidden = this.props.visible === false;
    if (hidden) {
      reader.setPaused(true);
    }
    const viewport = this.viewport();
    if (viewport) {
      reader.updateView(viewport, this.props.exaggeration ?? 1, this.props.selectedFields);
    }
    if (!hidden) {
      reader.setPaused(false);
    }
  }

  override renderLayers(): VoxelLayer[] {
    return (this.state.lifecycle.reader?.getTiles() ?? [])
      .filter((tile) => tile.mesh.count > 0)
      .map(
        (tile) =>
          new VoxelLayer({
            ...this.getSubLayerProps({ id: tile.id }),
            renderMode: 'cells',
            mesh: tile.mesh,
            palette: this.props.palette,
            exaggeration: this.props.exaggeration ?? 1,
            visibleBins: this.props.visibleBins ?? 0xffffffff,
            ...(this.props.physicalClipBounds
              ? { physicalClipBounds: this.props.physicalClipBounds }
              : {}),
          }),
      );
  }

  private closeReader(): void {
    const lifecycle = this.state.lifecycle;
    lifecycle.unsubscribe?.();
    lifecycle.unsubscribe = undefined;
    lifecycle.reader?.dispose();
    lifecycle.reader = undefined;
    lifecycle.opening?.abort();
    lifecycle.opening = undefined;
  }

  override finalizeState(): void {
    this.closeReader();
  }
}

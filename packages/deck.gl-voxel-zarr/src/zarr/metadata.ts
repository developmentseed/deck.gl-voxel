import {
  type AbsolutePath,
  defineStoreExtension,
  type GetOptions,
  withConsolidatedMetadata,
} from 'zarrita';
import type { ZarrStore } from '../storage/types.js';

/** Store access returned after reading Zarr root metadata. */
export interface MetadataReadResult {
  readonly store: ZarrStore;
  /** Undefined when Zarrita must detect the format while opening a node. */
  readonly format: 'v2' | 'v3' | undefined;
}

/**
 * Reuses consolidated metadata through Zarrita when the store provides it.
 * Reads the v3 root document first. V2 consolidated metadata is checked only when
 * that document is absent and the store has no path listing of its own.
 * Consolidated metadata is optional. Malformed metadata and failed requests still reject.
 * The returned store keeps its original extensions and does not retain the opening signal.
 */
export async function readStoreMetadata(
  input: ZarrStore,
  signal?: AbortSignal,
): Promise<MetadataReadResult> {
  signal?.throwIfAborted();
  const documents = new Map<AbsolutePath, Uint8Array | undefined>();
  const readDocument = async (path: AbsolutePath): Promise<unknown> => {
    const bytes = await input.get(path, signal ? { signal } : {});
    signal?.throwIfAborted();
    documents.set(path, bytes);
    return bytes === undefined ? undefined : JSON.parse(new TextDecoder().decode(bytes));
  };
  const metadata = await readDocument('/zarr.json');
  if (
    metadata !== undefined &&
    (!isRecord(metadata) ||
      metadata.zarr_format !== 3 ||
      (metadata.node_type !== 'array' && metadata.node_type !== 'group'))
  ) {
    throw new Error('Invalid Zarr v3 root metadata.');
  }
  let format: 'v2' | 'v3' | undefined = metadata === undefined ? undefined : 'v3';
  let consolidatedFormat: 'v2' | 'v3' | undefined;

  if (input.contents) {
    return { store: input, format };
  }

  // Older Zarr Python versions wrote null when consolidated metadata was absent.
  if (
    isRecord(metadata) &&
    metadata.consolidated_metadata !== undefined &&
    metadata.consolidated_metadata !== null
  ) {
    const consolidatedMetadata = metadata.consolidated_metadata;
    if (
      !isRecord(consolidatedMetadata) ||
      consolidatedMetadata.kind !== 'inline' ||
      !isRecord(consolidatedMetadata.metadata)
    ) {
      throw new Error('Invalid consolidated Zarr v3 metadata.');
    }
    consolidatedFormat = 'v3';
  } else if (metadata === undefined && !input.listPaths) {
    const consolidatedMetadata = await readDocument('/.zmetadata');
    if (consolidatedMetadata !== undefined) {
      if (
        !isRecord(consolidatedMetadata) ||
        consolidatedMetadata.zarr_consolidated_format !== 1 ||
        !isRecord(consolidatedMetadata.metadata)
      ) {
        throw new Error('Invalid consolidated Zarr v2 metadata.');
      }
      consolidatedFormat = 'v2';
      format = 'v2';
    }
  }

  // Zarrita reads consolidated metadata itself. Reuse the bytes fetched with the opening signal.
  const withCachedDocuments = defineStoreExtension((store) => ({
    async get(path: AbsolutePath, options?: GetOptions) {
      options?.signal?.throwIfAborted();
      return documents.has(path) ? documents.get(path) : store.get(path, options);
    },
  }));
  const cached = withCachedDocuments(input);
  const store = consolidatedFormat
    ? await withConsolidatedMetadata(cached, { format: consolidatedFormat })
    : cached;
  signal?.throwIfAborted();
  return { store, format };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

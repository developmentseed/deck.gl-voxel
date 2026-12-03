import { type AbsolutePath, withByteCaching, withConsolidatedMetadata } from 'zarrita';
import { withReadCancellation } from './store-requests.js';
import type { ZarrStore } from './store-types.js';

/** Store and format information found in the root metadata. */
export interface MetadataReadResult {
  readonly store: ZarrStore;

  /** Undefined when Zarrita must detect the format while opening a node. */
  readonly format: 'v2' | 'v3' | undefined;
}

/**
 * Uses Zarrita to reuse consolidated metadata when it is available.
 * Reads the v3 root document first.
 * If it is missing the v2 consolidated document is checked unless the store already lists paths.
 * Missing consolidation is allowed. Malformed metadata and failed requests still throw.
 * The returned store keeps its extensions. The opening signal is not kept.
 */
export async function readStoreMetadata(
  input: ZarrStore,
  signal?: AbortSignal,
): Promise<MetadataReadResult> {
  signal?.throwIfAborted();

  // Metadata is small and shared by opening and level discovery. Cache only
  // complete metadata documents so this store wrapper never keeps scalar chunks
  // or partial byte ranges in addition to the decoded source-chunk cache.
  const cached = withReadCancellation(
    withByteCaching(input, {
      keyFor: (path, range) =>
        !range && /\/(?:zarr\.json|\.zarray|\.zattrs|\.zmetadata)$/.test(path) ? path : undefined,
    }),
  );
  const readDocument = async (path: AbsolutePath): Promise<unknown> => {
    const bytes = await cached.get(path, signal ? { signal } : {});

    signal?.throwIfAborted();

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

  // A store that already exposes consolidated contents owns its metadata view.
  // Preserve its extensions rather than replacing that view with another wrapper.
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

  // Zarrita's optional consolidation helper also ignores malformed metadata. Validate it here first.
  const store = consolidatedFormat
    ? await withConsolidatedMetadata(cached, { format: consolidatedFormat })
    : cached;

  signal?.throwIfAborted();

  return { store, format };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

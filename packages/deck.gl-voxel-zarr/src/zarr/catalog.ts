import {
  type AbsolutePath,
  defineStoreExtension,
  type GetOptions,
  withConsolidatedMetadata,
} from 'zarrita';
import { openZarrStore } from '../storage/open.js';
import type { ZarrStorageOptions, ZarrStore, ZarrStoreInput } from '../storage/types.js';

/** Checks that parsed metadata is an object rather than null or an array. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Reads the Zarr v3 root document and reuses any metadata catalog stored inside it.
 * The catalog lets Zarrita read array metadata without a separate request for each array.
 * Without a catalog the returned store still supports reads by explicit path.
 * Byte-range reads and any existing path listing stay available.
 * @throws If the metadata is malformed or the root document cannot be read.
 */
export async function readConsolidatedCatalog(
  input: ZarrStore,
  signal: AbortSignal,
): Promise<{ store: ZarrStore; nodes: Record<string, unknown> | undefined }> {
  const bytes = await input.get('/zarr.json', { signal });
  const metadata: unknown = bytes ? JSON.parse(new TextDecoder().decode(bytes)) : undefined;
  let nodes: Record<string, unknown> | undefined;
  if (isRecord(metadata) && metadata.consolidated_metadata !== undefined) {
    const catalog = metadata.consolidated_metadata;
    if (!isRecord(catalog) || !isRecord(catalog.metadata)) {
      throw new Error('Invalid consolidated Zarr v3 metadata.');
    }
    nodes = catalog.metadata;
  }
  const withCachedRoot = defineStoreExtension((store) => ({
    async get(path: AbsolutePath, options?: GetOptions) {
      return path === '/zarr.json' ? bytes : store.get(path, options);
    },
  }));
  const cached = withCachedRoot(input);
  const store = nodes ? await withConsolidatedMetadata(cached, { format: 'v3' }) : cached;
  signal.throwIfAborted();
  return { store, nodes };
}

/**
 * Lists multiscale fields from a consolidated Zarr v3 catalog.
 * This reads root metadata without reading coordinates or scalar values.
 * Each returned field still needs validation by the reader that will load it.
 * Configure HTTP settings on an opened store or pass fetch settings with a URL.
 * @throws If the catalog is missing or malformed or its request fails.
 */
export async function discoverMultiscaleFields(
  input: ZarrStoreInput,
  options: {
    readonly signal?: AbortSignal;
    readonly fetch?: (request: Request) => Promise<Response>;
    readonly storage?: ZarrStorageOptions;
  } = {},
): Promise<readonly { path: string; attributes: Record<string, unknown> }[]> {
  const signal = options.signal ?? new AbortController().signal;
  const { nodes } = await readConsolidatedCatalog(
    await openZarrStore(input, {
      signal,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.storage && { storage: options.storage }),
      ...(typeof input === 'string' && { retry: true }),
    }),
    signal,
  );
  if (!nodes) {
    throw new Error(
      'Field discovery requires consolidated Zarr v3 metadata. Supply field paths when opening the reader.',
    );
  }
  return Object.entries(nodes).flatMap(([path, node]) =>
    isRecord(node) && isRecord(node.attributes) && isRecord(node.attributes.multiscales)
      ? [{ path, attributes: node.attributes }]
      : [],
  );
}

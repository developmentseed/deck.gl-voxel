import { type AsyncReadable, withConsolidatedMetadata } from 'zarrita';
import { createZarrStore, isRecord, type ZarrStoreInput } from './store.js';

/**
 * Uses inline Zarr v3 metadata when available and permits explicit paths without a catalog.
 * Transport failures and malformed metadata reject. A missing catalog leaves the store usable.
 */
export async function readConsolidatedCatalog(
  input: AsyncReadable,
  signal: AbortSignal,
): Promise<{ store: AsyncReadable; nodes: Record<string, unknown> | undefined }> {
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
  const cached: AsyncReadable = {
    get: (path, options) =>
      path === '/zarr.json' ? Promise.resolve(bytes) : input.get(path, options),
    ...(input.getRange ? { getRange: input.getRange.bind(input) } : {}),
  };
  const store = nodes ? await withConsolidatedMetadata(cached, { format: 'v3' }) : cached;
  signal.throwIfAborted();
  return { store, nodes };
}

/**
 * Lists multiscale field candidates from a consolidated Zarr v3 catalog without reading values.
 * Candidates still need validation against the selected reader's geometry and array requirements.
 * Configure transport on an opened store, or pass fetch settings for a URL.
 * @throws {Error} If the catalog is absent, invalid, or cannot be read.
 */
export async function discoverMultiscaleFields(
  input: ZarrStoreInput,
  options: {
    readonly signal?: AbortSignal;
    readonly fetch?: (request: Request) => Promise<Response>;
  } = {},
): Promise<readonly { path: string; attributes: Record<string, unknown> }[]> {
  const signal = options.signal ?? new AbortController().signal;
  const { nodes } = await readConsolidatedCatalog(
    createZarrStore(input, {
      signal,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      retry: true,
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

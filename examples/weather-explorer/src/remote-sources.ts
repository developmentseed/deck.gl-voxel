import { openZarrStore, type ZarrStore } from '@developmentseed/deck.gl-voxel-zarr';
import { LRUCache } from 'lru-cache';
import { withByteCaching } from 'zarrita';

// Keep encoded responses when switching fields or dates without allowing each store
// to retain more than 128 MiB. Decoded chunks have a separate package-owned budget.
const ENCODED_CACHE_BYTES = 128 * 1024 * 1024;

// Wrap responses because LRUCache cannot retain undefined as a cached value.
// An entry with no bytes means the store already confirmed that the path is missing.
type CachedResponse = { readonly bytes: Uint8Array | undefined };

/**
 * Reuses remote snapshots and encoded bytes across dataset changes.
 * Each URL has a 128 MiB byte cache. Decoded chunks remain owned by each layer.
 * Dispose with the viewer to cancel opening and release cached bytes.
 */
export class RemoteSources {
  private readonly lifetime = new AbortController();
  private readonly sources = new Map<string, () => Promise<ZarrStore>>();
  private readonly caches = new Set<LRUCache<string, CachedResponse>>();

  constructor(private readonly fetch: (request: Request) => Promise<Response>) {}

  /** Returns a stable source opener for this URL. Failed opening can be retried. */
  get(url: string): () => Promise<ZarrStore> {
    const existing = this.sources.get(url);

    if (existing) {
      return existing;
    }

    const cache = new LRUCache<string, CachedResponse>({
      maxSize: ENCODED_CACHE_BYTES,
      // LRUCache requires a positive size even for an empty or missing response.
      sizeCalculation: (response) => (response.bytes?.byteLength ?? 0) + 1,
    });
    let pending: Promise<ZarrStore> | undefined;
    const open = (): Promise<ZarrStore> => {
      this.lifetime.signal.throwIfAborted();
      pending ??= openZarrStore(url, { fetch: this.fetch, signal: this.lifetime.signal })
        .then((store) =>
          withByteCaching(store, {
            cache: {
              has: (key) => cache.has(key),
              get: (key) => cache.get(key)?.bytes,
              set: (key, value) => {
                cache.set(key, { bytes: value });
              },
            },
          }),
        )
        .catch((error: unknown) => {
          pending = undefined;
          throw error;
        });

      return pending;
    };

    this.caches.add(cache);
    this.sources.set(url, open);

    return open;
  }

  /** Drops opened snapshots and cached bytes so an explicit reload can fetch fresh data. */
  clear(): void {
    for (const cache of this.caches) {
      cache.clear();
    }

    this.caches.clear();
    this.sources.clear();
  }

  /** Cancels shared opening and drops the viewer's remote data caches. */
  dispose(): void {
    this.lifetime.abort();
    this.clear();
  }
}

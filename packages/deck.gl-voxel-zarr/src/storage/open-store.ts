import { FetchStore } from 'zarrita';
import { createFetchHandler, withReadCancellation } from './store-requests.js';
import type {
  OpenZarrStoreOptions,
  ZarrStorageOptions,
  ZarrStore,
  ZarrStoreInput,
} from './store-types.js';

/**
 * Opens storage that Zarr readers can use without selecting a field.
 * Opening a Zarr URL makes no HTTP requests. Requests start when the returned store is read.
 * Opening an Icechunk URL loads repository metadata and selects one snapshot.
 *
 * An opened input store keeps its own HTTP settings and repository selection.
 * The caller still owns that store. The opening signal applies only until this call finishes.
 * Pass a signal to each later read to cancel it.
 * @throws If the URL or repository settings are invalid.
 * @throws If URL settings are supplied with an already opened store.
 * @throws If opening fails or is cancelled.
 */
export async function openZarrStore(
  input: ZarrStoreInput,
  options: OpenZarrStoreOptions = {},
): Promise<ZarrStore> {
  options.signal?.throwIfAborted();

  if (typeof input !== 'string') {
    if (options.storage || options.fetch || options.retry !== undefined) {
      throw new Error('Configure transport and repository selection on the opened store.');
    }

    return withReadCancellation(input);
  }

  const url = new URL(input);

  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(
      'Storage URLs must use HTTP or HTTPS. Pass an opened store for other backends.',
    );
  }

  const storageOptions: ZarrStorageOptions =
    options.storage ??
    (url.pathname.replace(/\/+$/, '').endsWith('.icechunk')
      ? { type: 'icechunk' }
      : { type: 'zarr' });

  if (storageOptions.type === 'zarr') {
    return withReadCancellation(
      new FetchStore(url, { fetch: createFetchHandler(options), useSuffixRequest: true }),
    );
  }

  if (storageOptions.type !== 'icechunk') {
    throw new Error('Storage type must be zarr or icechunk.');
  }

  const { openIcechunkStore } = await import('./icechunk-store.js');

  options.signal?.throwIfAborted();

  return withReadCancellation(await openIcechunkStore(url, storageOptions, options));
}

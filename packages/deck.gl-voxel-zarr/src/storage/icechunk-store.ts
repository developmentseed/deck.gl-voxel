import { IcechunkStore, NotFoundError, type Storage, StorageError } from 'icechunk-js';
import { type AbsolutePath, defineStoreExtension, FetchStore } from 'zarrita';
import { createFetchHandler } from './store-requests.js';
import type { OpenZarrStoreOptions, ZarrStorageOptions, ZarrStore } from './store-types.js';

/**
 * Opens an Icechunk snapshot as a store that Zarrita can read.
 * The same fetch hook handles repository files and chunks stored in external files.
 * The path listing comes from snapshot metadata without reading scalar data.
 */
export async function openIcechunkStore(
  repositoryUrl: URL,
  storageOptions: Extract<ZarrStorageOptions, { type: 'icechunk' }>,
  options: OpenZarrStoreOptions,
): Promise<ZarrStore> {
  const { type: _type, ...snapshotSelection } = storageOptions;
  const selectionValues = Object.values(snapshotSelection);

  if (
    selectionValues.length > 1 ||
    selectionValues.some((value) => typeof value !== 'string' || !value.trim())
  ) {
    throw new Error('Select one nonempty Icechunk branch, tag or snapshot.');
  }

  const fetcher = createFetchHandler(options);
  const httpStore = new FetchStore(repositoryUrl, { fetch: fetcher, useSuffixRequest: true });
  const storage: Storage = {
    async getObject(path, range, request) {
      const key: AbsolutePath = `/${path.replace(/^\/+/, '')}`;
      const bytes = range
        ? await httpStore.getRange(
            key,
            { offset: range.start, length: range.end - range.start },
            request,
          )
        : await httpStore.get(key, request);

      if (bytes === undefined) {
        throw new NotFoundError(path);
      }

      return bytes;
    },

    async exists(path, request) {
      try {
        await this.getObject(path, undefined, request);

        return true;
      } catch (error) {
        if (error instanceof NotFoundError) {
          return false;
        }

        throw error;
      }
    },

    listPrefix() {
      throw new StorageError('HTTP storage cannot list repository objects.');
    },
  };

  const store = await IcechunkStore.open(storage, {
    ...snapshotSelection,
    ...(options.signal && { signal: options.signal }),
    fetchClient: { fetch: (input, init) => fetcher(new Request(input, init)) },
  });

  options.signal?.throwIfAborted();

  const withPathListing = defineStoreExtension(() => ({
    listPaths: () => store.listNodes().map((node) => node.path),
  }));

  return withPathListing(store);
}

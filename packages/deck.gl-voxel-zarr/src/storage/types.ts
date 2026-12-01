import type { AsyncReadable, Readable } from 'zarrita';

/**
 * Reads encoded Zarr data by key.
 * Metadata and chunks are returned as bytes for Zarrita to decode.
 * Stores that support partial reads also provide getRange.
 */
export interface ZarrStore extends AsyncReadable {
  /**
   * Lists the arrays and groups already known to this store.
   * Paths start at the store root. Listing does not read array chunks.
   * Stores without a known list of paths leave this method undefined.
   */
  readonly listPaths?: () => readonly string[];
}

/**
 * A root URL or a store that the caller has already opened.
 * Configure HTTP settings on an opened store before passing it to a reader.
 * The caller keeps ownership of that store.
 */
export type ZarrStoreInput = string | (Readable & Pick<ZarrStore, 'listPaths'>);

/**
 * Chooses the Icechunk snapshot to read. A snapshot is a fixed version of a repository.
 * A branch or tag is resolved once when the store opens. A snapshot ID selects that version directly.
 * Set only one of these options.
 */
export type IcechunkReference =
  | { readonly branch: string; readonly tag?: never; readonly snapshot?: never }
  | { readonly tag: string; readonly branch?: never; readonly snapshot?: never }
  | { readonly snapshot: string; readonly branch?: never; readonly tag?: never };

/**
 * Chooses direct HTTP access to Zarr keys or an Icechunk repository.
 * Both backends provide Zarr metadata and encoded chunk bytes.
 * Icechunk opens the main branch unless a different revision is selected.
 * This setting only controls storage. Field selection happens in the reader.
 */
export type ZarrStorageOptions =
  | { readonly type: 'zarr' }
  | ({ readonly type: 'icechunk' } & (
      | IcechunkReference
      | {
          readonly branch?: never;
          readonly tag?: never;
          readonly snapshot?: never;
        }
    ));

/**
 * Settings for opening storage.
 * HTTP settings and repository selection apply only to URL inputs.
 */
export interface OpenZarrStoreOptions {
  /**
   * Overrides the storage type inferred from the URL path.
   * Paths ending in .icechunk use Icechunk by default. A trailing slash is allowed.
   * Other paths use Zarr HTTP access.
   */
  readonly storage?: ZarrStorageOptions;

  /**
   * Runs every HTTP request made by a URL-backed store.
   * Use this hook for authentication or URL rewriting.
   * Keep the original headers and signal so byte ranges and cancellation still work.
   */
  readonly fetch?: (request: Request) => Promise<Response>;

  /**
   * Retries failed fetch calls and HTTP 429 responses.
   * Responses with HTTP 500 or higher are also retried.
   * Each request gets at most three attempts with a 30 second timeout per attempt.
   * @default false
   */
  readonly retry?: boolean;

  /**
   * Cancels store opening. This signal stops applying once opening succeeds.
   * Pass a signal to get or getRange to cancel a later read.
   */
  readonly signal?: AbortSignal;
}

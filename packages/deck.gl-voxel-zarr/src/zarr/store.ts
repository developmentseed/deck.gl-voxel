import {
  type AbsolutePath,
  type AsyncReadable,
  FetchStore,
  type GetOptions,
  type RangeQuery,
  type Readable,
} from 'zarrita';

/** A URL-backed Zarr root or an opened store whose transport stays owned by the caller. */
export type ZarrStoreInput = string | Readable;

interface StoreOptions {
  readonly fetch?: (request: Request) => Promise<Response>;
  readonly signal?: AbortSignal;
  /** Gets the current read batch's cancellation signal when a request starts. */
  readonly getBatchSignal?: () => AbortSignal;
  readonly retry?: boolean;
}

/** Narrows external JSON to an object with named properties. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function fetchWithRetries(
  request: Request,
  fetcher: (request: Request) => Promise<Response>,
): Promise<Response> {
  let last: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    request.signal.throwIfAborted();
    try {
      const response = await fetcher(
        new Request(request, {
          signal: AbortSignal.any([request.signal, AbortSignal.timeout(30_000)]),
        }),
      );
      if (
        response.ok ||
        response.status === 404 ||
        (response.status < 500 && response.status !== 429)
      ) {
        return response;
      }
      await response.body?.cancel();
      last = new Error(`HTTP ${response.status}`);
    } catch (error) {
      request.signal.throwIfAborted();
      last = error;
    }
    if (attempt < 2) {
      await new Promise<void>((resolve) => setTimeout(resolve, 200 * 2 ** attempt));
    }
  }
  throw new Error('Zarr request failed after three attempts.', { cause: last });
}

/**
 * Wraps a URL or readable store without taking ownership of the supplied store.
 * Fetch settings apply to URLs. Each read keeps the batch signal active when it starts.
 * Readers choose whether to enable the bounded HTTP retry policy.
 */
export function createZarrStore(input: ZarrStoreInput, options: StoreOptions = {}): AsyncReadable {
  if (typeof input !== 'string' && options.fetch) {
    throw new Error(
      'Configure fetch on the opened store, rather than supplying URL fetch settings.',
    );
  }
  const fetcher = options.fetch ?? globalThis.fetch;
  const inner =
    typeof input === 'string'
      ? new FetchStore(input, {
          useSuffixRequest: true,
          fetch: options.retry ? (request) => fetchWithRetries(request, fetcher) : fetcher,
        })
      : input;
  const readOptions = (request?: GetOptions): GetOptions => {
    const signals = [options.signal, request?.signal, options.getBatchSignal?.()].filter(
      (signal): signal is AbortSignal => signal !== undefined,
    );
    const first = signals[0];
    return first ? { signal: signals.length === 1 ? first : AbortSignal.any(signals) } : {};
  };
  const getRange = inner.getRange?.bind(inner);
  return {
    async get(path, request) {
      const settings = readOptions(request);
      settings.signal?.throwIfAborted();
      const bytes = await inner.get(path, settings);
      settings.signal?.throwIfAborted();
      return bytes;
    },
    ...(getRange
      ? {
          async getRange(path: AbsolutePath, range: RangeQuery, request?: GetOptions) {
            const settings = readOptions(request);
            settings.signal?.throwIfAborted();
            const bytes = await getRange(path, range, settings);
            settings.signal?.throwIfAborted();
            return bytes;
          },
        }
      : {}),
  };
}

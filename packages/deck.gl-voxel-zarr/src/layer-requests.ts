import type { Layer } from '@deck.gl/core';

/** HTTP settings used by URL sources. Opened stores configure their own transport. */
export interface ZarrLoadOptions {
  core?: { fetch?: Omit<RequestInit, 'signal'> };
  /** Older spelling of core.fetch. Core settings take precedence. */
  fetch?: Omit<RequestInit, 'signal'>;
}

/** Original byte request and layer context supplied to a URL request hook. */
export interface ZarrFetchContext {
  propName: string;
  layer: Layer;
  loadOptions: ZarrLoadOptions;
  signal: AbortSignal;
  /** Preserve this request when rewriting a URL so ranges and cancellation survive. */
  request: Request;
}

/** Returns an encoded byte response for Zarrita to decode. */
export type ZarrFetch = (url: string, context: ZarrFetchContext) => Response | Promise<Response>;

/** Fetches the original byte request with its headers and cancellation signal. */
export const fetchZarrRequest: ZarrFetch = (url, { request }) =>
  globalThis.fetch(new Request(url, request));

/** Applies layer URL hooks while preserving Zarrita's range headers and cancellation signal. */
export function createZarrTransport(
  layer: Layer,
  fetch: ZarrFetch = fetchZarrRequest,
  options: ZarrLoadOptions | null | undefined = {},
): (request: Request) => Promise<Response> {
  const loadOptions = options ?? {};

  return async (request) => {
    const legacy = loadOptions.fetch;
    const core = loadOptions.core?.fetch;
    const headers = new Headers(legacy?.headers);

    new Headers(core?.headers).forEach((value, key) => {
      headers.set(key, value);
    });
    request.headers.forEach((value, key) => {
      headers.set(key, value);
    });

    const prepared = new Request(request, {
      ...legacy,
      ...core,
      headers,
      signal: request.signal,
    });
    const response: unknown = await fetch(prepared.url, {
      propName: 'source',
      layer: layer.getCurrentLayer() ?? layer,
      loadOptions,
      signal: prepared.signal,
      request: prepared,
    });

    if (!(response instanceof Response)) {
      throw new Error(
        'ZarrVoxelLayer fetch must return a raw Response. Zarrita decodes the response bytes.',
      );
    }

    return response;
  };
}

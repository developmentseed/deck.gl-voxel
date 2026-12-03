import type { Chunk, registry } from 'zarrita';
import type { GribberishRequest, GribberishResponse } from './gribberish.js';

let publishedCodec: ReturnType<typeof loadPublishedCodec> | undefined;

// Import inside a decode request so module-loading failures reach the caller's
// error handler. Browser module caching keeps one copy of the published WASM code.
async function loadPublishedCodec() {
  const { registerGribberishCodec } = await import('@mattnucc/gribberish/zarr');
  const published: typeof registry = new Map();

  registerGribberishCodec(published);

  const load = published.get('gribberish');

  if (!load) {
    throw new Error('The published GRIB decoder did not register its codec.');
  }

  return load();
}

globalThis.onmessage = async ({ data }: MessageEvent<GribberishRequest>) => {
  try {
    // Gribberish expects the metadata field name used before Zarrita 0.7.
    const compatibleMetadata = {
      ...data.metadata,
      data_type: data.metadata.dataType,
    };
    publishedCodec ??= loadPublishedCodec();

    const PublishedCodec = await publishedCodec;
    const codec = PublishedCodec.fromConfig(data.configuration, compatibleMetadata);
    const chunk: unknown = await codec.decode(data.bytes);

    if (!isNumericChunk(chunk)) {
      throw new Error('The published GRIB decoder returned an invalid chunk.');
    }

    globalThis.postMessage({ id: data.id, chunk } satisfies GribberishResponse, {
      transfer: [chunk.data.buffer],
    });
  } catch (error) {
    globalThis.postMessage({
      id: data.id,
      error: error instanceof Error ? error.message : String(error),
    } satisfies GribberishResponse);
  }
};

function isNumericChunk(value: unknown): value is Chunk<'float32' | 'float64'> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'data' in value &&
    (value.data instanceof Float32Array || value.data instanceof Float64Array) &&
    'shape' in value &&
    Array.isArray(value.shape) &&
    value.shape.every(Number.isSafeInteger) &&
    'stride' in value &&
    Array.isArray(value.stride) &&
    value.stride.every(Number.isSafeInteger)
  );
}

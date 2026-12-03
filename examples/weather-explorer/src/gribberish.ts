import { type Chunk, registry } from 'zarrita';

// Zarrita exposes the registry but keeps its codec constructor type internal.
// Derive it here so the worker receives the metadata Zarrita actually supplies.
type CodecLoader = NonNullable<ReturnType<typeof registry.get>>;
type CodecConstructor = Awaited<ReturnType<CodecLoader>>;

/** One published-codec decode job. Bytes are a private copy that the worker can own. */
export interface GribberishRequest {
  readonly id: number;
  readonly bytes: Uint8Array;
  readonly configuration: unknown;
  readonly metadata: Parameters<CodecConstructor['fromConfig']>[1];
}

/** A decoded chunk or an error from the published decoder. */
export type GribberishResponse =
  | { readonly id: number; readonly chunk: Chunk<'float32' | 'float64'> }
  | { readonly id: number; readonly error: string };

let worker: Worker | undefined;
let nextId = 0;
const pending = new Map<
  number,
  {
    resolve: (chunk: Chunk<'float32' | 'float64'>) => void;
    reject: (error: Error) => void;
  }
>();

/** Stops the example's decoder and rejects outstanding jobs. Later reads can start a new worker. */
export function disposeGribberishDecoder(error = new Error('GRIB decoder stopped.')): void {
  worker?.terminate();
  worker = undefined;

  for (const job of pending.values()) {
    job.reject(error);
  }

  pending.clear();
}

function getWorker(): Worker {
  if (!worker) {
    worker = new Worker(new URL('./gribberish.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }: MessageEvent<GribberishResponse>) => {
      const job = pending.get(data.id);

      pending.delete(data.id);

      if ('error' in data) {
        job?.reject(new Error(data.error));
      } else {
        job?.resolve(data.chunk);
      }
    };
    worker.onerror = (event) => disposeGribberishDecoder(new Error(event.message));
    worker.onmessageerror = () =>
      disposeGribberishDecoder(new Error('Cannot read GRIB worker response.'));
  }

  return worker;
}

/**
 * Registers the published GRIB decoder in Zarrita through the example's worker.
 * Call once before opening a store that uses the gribberish codec. The worker
 * starts on the first decode so other datasets do not load the WASM runtime.
 * The viewer calls {@link disposeGribberishDecoder} when it is disposed.
 */
export function registerGribberishCodec(): void {
  registry.set('gribberish', async () => ({
    fromConfig(configuration, metadata) {
      return {
        kind: 'array_to_bytes',
        encode() {
          throw new Error('The published GRIB decoder is read-only.');
        },
        decode(bytes: Uint8Array) {
          const target = getWorker();
          const id = nextId++;

          // Transfer a private copy to the worker. Transferring the original would
          // empty the buffer Zarrita still needs for cached reads.
          const copy = bytes.slice();

          return new Promise<Chunk<'float32' | 'float64'>>((resolve, reject) => {
            pending.set(id, { resolve, reject });

            try {
              target.postMessage(
                { id, bytes: copy, configuration, metadata } satisfies GribberishRequest,
                [copy.buffer],
              );
            } catch (error) {
              pending.delete(id);
              reject(error);
            }
          });
        },
      };
    },
  }));
}

import.meta.hot?.dispose(() => disposeGribberishDecoder());

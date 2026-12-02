import { prepareGridVolume } from '../../dist/index.js';

/** Uses the same preparation and conversion boundary as the volume renderer. */
export async function readVolume(reader, frameIndex, options) {
  return prepareGridVolume(
    await reader.readPrepared(frameIndex, {
      ...options,
      ...(options?.onProgress && {
        onGridProgress: (grid) => options.onProgress(prepareGridVolume(grid)),
      }),
    }),
  );
}

export async function readVolumeFrame(reader, frameIndex, signal) {
  return prepareGridVolume(
    await reader.readPrepared(
      frameIndex,
      signal
        ? {
            signal,
            volumeToClip: [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, -1, -1, -1, 1],
          }
        : undefined,
    ),
  );
}

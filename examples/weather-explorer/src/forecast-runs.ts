import type { ZarrStore } from '@developmentseed/deck.gl-voxel-zarr';
import { get, open, root } from 'zarrita';

/** One forecast run with its original array index and UTC picker labels. */
export interface ForecastRun {
  /** Index to pass to the layer's selection prop. Sorting runs must not change it. */
  readonly index: number;

  /** Time the run starts in milliseconds since the Unix epoch. */
  readonly time: number;

  /** UTC calendar date in the YYYY-MM-DD form required by a native date input. */
  readonly date: string;

  /** UTC run label such as 00:00 or 06:00. */
  readonly hour: string;
}

/**
 * Reads only the run times used by the Dynamical forecast pickers.
 * These examples publish a one-dimensional coordinate in seconds since 1970-01-01.
 * This helper does not interpret other time units or read forecast values.
 */
export async function readForecastRuns(
  store: ZarrStore,
  coordinate: string,
  signal: AbortSignal,
): Promise<readonly ForecastRun[]> {
  const array = await open(root(store).resolve(coordinate), { kind: 'array', signal });

  if (
    array.shape.length !== 1 ||
    array.attrs.units !== 'seconds since 1970-01-01' ||
    !(array.is('number') || array.is('bigint'))
  ) {
    throw new Error('Forecast runs need a numeric coordinate in seconds since 1970-01-01.');
  }

  const values = await get(array, undefined, { signal });
  const runs: ForecastRun[] = [];

  for (const [index, seconds] of values.data.entries()) {
    const time = Number(seconds) * 1000;
    const date = new Date(time);

    if (!Number.isSafeInteger(time) || !Number.isFinite(date.getTime())) {
      continue;
    }

    // ISO uses UTC and starts with YYYY-MM-DDTHH:mm. Use those fixed parts
    // directly so local time zones cannot shift the date input to another day.
    const utc = date.toISOString();

    runs.push({ index, time, date: utc.slice(0, 10), hour: utc.slice(11, 16) });
  }

  if (runs.length === 0) {
    throw new Error('The store has no forecast run times.');
  }

  return runs.sort((a, b) => a.time - b.time);
}

import type { Dataset } from './datasets.js';

const HOUR_MS = 60 * 60 * 1000;

const stackedTimeFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC',
  timeZoneName: 'short',
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/** Maps display Z to the nearest forecast time. Clamps outer faces to the first or last step. */
export function formatStackedTime(
  stack: NonNullable<Dataset['stackedTime']>,
  meters: number,
): string {
  const index = Math.max(0, Math.min(stack.count - 1, Math.round(meters / stack.spacingMeters)));

  return stackedTimeFormat.format(stack.startTime + index * stack.stepHours * HOUR_MS);
}

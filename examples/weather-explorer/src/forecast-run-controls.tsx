import { Input } from '@deck.gl-voxel/example-ui/components/input';
import { Label } from '@deck.gl-voxel/example-ui/components/label';
import {
  NativeSelect,
  NativeSelectOption,
} from '@deck.gl-voxel/example-ui/components/native-select';
import { useEffect, useState } from 'react';
import type { Dataset } from './datasets.js';
import type { ForecastRun } from './forecast-runs.js';
import type { ExampleViewer } from './viewer.js';

/**
 * Selects a published forecast date and UTC run without converting to local time.
 * The parent gives this component a new key when the dataset or store revision
 * changes so loading state belongs to one coordinate read. Loading and errors
 * go to the panel's shared status instead of a second message below the inputs.
 */
export function ForecastRunControls({
  dataset,
  view,
  value,
  onChange,
  onLoadingChange,
  onError,
}: {
  readonly dataset: Dataset;
  readonly view: ExampleViewer;
  readonly value: number | undefined;
  readonly onChange: (run: ForecastRun) => void;
  readonly onLoadingChange: (loading: boolean) => void;
  readonly onError: (error: Error | undefined) => void;
}) {
  const [forecastRuns, setForecastRuns] = useState<readonly ForecastRun[]>([]);

  useEffect(() => {
    let active = true;

    onError(undefined);
    onLoadingChange(true);

    view.readForecastRuns(dataset).then(
      (runs) => {
        if (active) {
          setForecastRuns(runs);
          onLoadingChange(false);
        }
      },
      (failure: unknown) => {
        if (active) {
          onError(failure instanceof Error ? failure : new Error(String(failure)));
          onLoadingChange(false);
        }
      },
    );

    return () => {
      active = false;
    };
  }, [view, dataset, onLoadingChange, onError]);

  const currentRun = forecastRuns.find((run) => run.time === value);
  const dailyRuns = forecastRuns.filter((run) => run.date === currentRun?.date);
  const firstRun = forecastRuns[0];
  const lastRun = forecastRuns[forecastRuns.length - 1];

  return (
    <div className="grid grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)] gap-3">
      <div className="grid gap-2">
        <Label htmlFor="forecast-date">Forecast date (UTC)</Label>
        <Input
          id="forecast-date"
          type="date"
          className="pointer-coarse:min-h-12"
          value={currentRun?.date ?? ''}
          min={firstRun?.date}
          max={lastRun?.date}
          disabled={!currentRun}
          onChange={(event) => {
            const runs = forecastRuns.filter((run) => run.date === event.target.value);
            const run = runs.find((run) => run.hour === currentRun?.hour) ?? runs[0];

            if (run) {
              onChange(run);
            }
          }}
        />
      </div>
      <div className="grid gap-2 [&_[data-slot=native-select-wrapper]]:w-full">
        <Label htmlFor="forecast-run">Run (UTC)</Label>
        <NativeSelect
          id="forecast-run"
          value={currentRun?.index ?? ''}
          disabled={!currentRun}
          onChange={(event) => {
            const run = dailyRuns.find((run) => run.index === Number(event.target.value));

            if (run) {
              onChange(run);
            }
          }}
        >
          {dailyRuns.map((run) => (
            <NativeSelectOption key={run.index} value={run.index}>
              {run.hour}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>
    </div>
  );
}

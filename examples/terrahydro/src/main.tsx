import { Button } from '@deck.gl-voxel/example-ui/components/button';
import { Card, CardContent, CardFooter } from '@deck.gl-voxel/example-ui/components/card';
import { Checkbox } from '@deck.gl-voxel/example-ui/components/checkbox';
import { Label } from '@deck.gl-voxel/example-ui/components/label';
import {
  NativeSelect,
  NativeSelectOption,
} from '@deck.gl-voxel/example-ui/components/native-select';
import { Slider } from '@deck.gl-voxel/example-ui/components/slider';
import { Spinner } from '@deck.gl-voxel/example-ui/components/spinner';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  FORECAST_COUNT,
  type ForecastField,
  fields,
  forecastTime,
  forecastTimeFormat,
  STORE_URL,
} from './datasets.js';
import { HoverTooltip } from './hover-tooltip.js';
import { ForecastViewer, type HoverSample, type RenderStats } from './viewer.js';
import 'maplibre-gl/dist/maplibre-gl.css';
import './style.css';

const ChunkInspector = lazy(() =>
  import('@deck.gl-voxel/example-ui/inspector').then((module) => ({
    default: module.ChunkInspector,
  })),
);
const formatNumber = new Intl.NumberFormat('en', { maximumSignificantDigits: 3 });
function App() {
  const map = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [viewer, setViewer] = useState<ForecastViewer>();
  const [field, setField] = useState<ForecastField>(() => {
    const requested = new URLSearchParams(location.search).get('field');
    const initialField = fields.find((candidate) => candidate.id === requested) ?? fields[0];
    if (!initialField) {
      throw new Error('The forecast example requires at least one variable.');
    }
    return initialField;
  });
  const [density, setDensity] = useState(1);
  const [exaggeration, setExaggeration] = useState(1);
  const [through, setThrough] = useState(FORECAST_COUNT - 1);
  const [range, setRange] = useState<readonly [number, number]>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error>();
  const [revision, setRevision] = useState(0);
  const [stats, setStats] = useState<RenderStats>();
  const [hover, setHover] = useState<HoverSample>();
  const [inspector, setInspector] = useState(
    new URLSearchParams(location.search).get('debug') === '1',
  );
  const callbacks = useMemo(
    () => ({
      onLoading: (busy: boolean) => {
        setLoading(busy);
        if (busy) {
          setError(undefined);
        }
      },
      onError: (failure: Error) => {
        setError(failure);
        setLoading(false);
      },
      onRange: setRange,
      onStats: setStats,
      onHover: setHover,
    }),
    [],
  );

  useEffect(() => {
    if (!map.current || !canvas.current) {
      return;
    }
    if (!('gpu' in navigator)) {
      setError(new Error('Open this example in a browser with WebGPU enabled.'));
      setLoading(false);
      return;
    }
    let instance: ForecastViewer;
    try {
      instance = new ForecastViewer(map.current, canvas.current, callbacks);
    } catch (failure) {
      callbacks.onError(failure instanceof Error ? failure : new Error(String(failure)));
      return;
    }
    setViewer(instance);
    return () => instance.dispose();
  }, [callbacks]);

  useEffect(() => {
    viewer?.update({
      field,
      density,
      exaggeration,
      through,
      revision,
      range,
    });
  }, [viewer, field, density, exaggeration, through, revision, range]);

  const closeInspector = useCallback(() => {
    setInspector(false);
    requestAnimationFrame(() => document.getElementById('show-inspector')?.focus());
  }, []);
  const reload = useCallback(() => {
    setRange(undefined);
    setRevision((value) => value + 1);
  }, []);
  const legend = `linear-gradient(to right, ${field.colors.map((color) => `rgb(${color.join(' ')})`).join(', ')})`;

  return (
    <main>
      <section ref={map} id="map" aria-label="Data map" />
      <canvas
        ref={canvas}
        id="volume"
        aria-label="3D forecast. Drag to pan, right-drag to rotate, scroll to zoom."
        tabIndex={0}
      />
      <Card
        id="controls"
        role="region"
        aria-label="Visualization controls"
        data-state={error ? 'error' : loading ? 'loading' : 'ready'}
        className={`fixed top-4 left-4 z-20 max-h-[calc(100dvh-2rem)] w-96 max-w-[calc(100dvw-2rem)] gap-5 overflow-y-auto rounded-xl bg-card/80 py-5 backdrop-blur-xl ${inspector ? 'max-sm:hidden' : ''}`}
      >
        <CardContent className="grid gap-5 px-5">
          <div className="grid gap-2 [&_[data-slot=native-select-wrapper]]:w-full">
            <div className="flex h-8 items-center justify-between gap-3">
              <Label htmlFor="variable">Variable</Label>
              <span id="status" role="status" className="flex items-center gap-2 text-xs">
                {loading ? (
                  <>
                    <Spinner className="size-4" />
                    Loading…
                  </>
                ) : null}
              </span>
            </div>
            <NativeSelect
              id="variable"
              value={field.id}
              onChange={(event) => {
                const next = fields.find((candidate) => candidate.id === event.target.value);
                if (next && next !== field) {
                  setField(next);
                  setRange(undefined);
                  setLoading(true);
                  setError(undefined);
                }
              }}
            >
              {fields.map((candidate) => (
                <NativeSelectOption key={candidate.id} value={candidate.id}>
                  {candidate.label}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error.message}
            </p>
          ) : null}
          <div className="grid gap-3">
            <Label htmlFor="forecast-through">Forecast through</Label>
            <output className="text-xs tabular-nums">
              {forecastTimeFormat.format(forecastTime(through))}
            </output>
            <Slider
              id="forecast-through"
              aria-label="Forecast through"
              min={0}
              max={FORECAST_COUNT - 1}
              step={1}
              value={[through]}
              onValueChange={(value) => setThrough(value[0] ?? through)}
            />
          </div>
          <div className="grid gap-3">
            <div className="flex justify-between">
              <Label htmlFor="density">Density</Label>
              <output className="text-xs tabular-nums">{density.toFixed(1)}×</output>
            </div>
            <Slider
              id="density"
              aria-label="Density"
              min={0.1}
              max={4}
              step={0.1}
              value={[density]}
              onValueChange={(value) => setDensity(value[0] ?? density)}
            />
          </div>
          <div className="grid gap-3">
            <div className="flex justify-between">
              <Label htmlFor="stack-spacing">Stack spacing</Label>
              <output className="text-xs tabular-nums">{exaggeration.toFixed(1)}×</output>
            </div>
            <Slider
              id="stack-spacing"
              aria-label="Stack spacing"
              min={0.1}
              max={4}
              step={0.1}
              value={[exaggeration]}
              onValueChange={(value) => setExaggeration(value[0] ?? exaggeration)}
            />
          </div>
          <div className="grid gap-2">
            <div aria-hidden="true" className="h-2 rounded-sm" style={{ background: legend }} />
            <div className="flex justify-between text-xs tabular-nums">
              <span>{range ? formatNumber.format(range[0]) : '—'}</span>
              <span>{field.unit}</span>
              <span>{range ? formatNumber.format(range[1]) : '—'}</span>
            </div>
          </div>
          <dl
            id="render-stats"
            className="grid grid-cols-2 gap-1 text-xs tabular-nums text-muted-foreground"
          >
            <dt>FPS while moving</dt>
            <dd className="text-right">{stats?.fps ? stats.fps.toFixed(0) : '—'}</dd>
            <dt>Drawing buffer</dt>
            <dd className="text-right">{stats ? `${stats.width} × ${stats.height}` : '—'}</dd>
            <dt>Prepared samples</dt>
            <dd className="text-right">{stats?.samples.toLocaleString() ?? '—'}</dd>
          </dl>
        </CardContent>
        <CardFooter className="grid gap-4 px-5 text-xs text-muted-foreground">
          <Label className="flex items-center gap-2 text-xs">
            <Checkbox
              id="show-inspector"
              checked={inspector}
              onCheckedChange={(value) => setInspector(value === true)}
            />
            Chunk inspector
          </Label>
          {STORE_URL ? (
            <Button
              variant="link"
              size="sm"
              asChild
              className="h-auto w-fit justify-start p-0 text-xs"
            >
              <a href={`${STORE_URL}/.zmetadata`} target="_blank" rel="noopener noreferrer">
                Dataset metadata
              </a>
            </Button>
          ) : null}
        </CardFooter>
      </Card>
      {hover ? <HoverTooltip sample={hover} /> : null}
      {inspector && viewer ? (
        <Suspense
          fallback={<Spinner className="fixed top-4 right-4 z-30" aria-label="Loading inspector" />}
        >
          <ChunkInspector
            key={`${field.id}-${revision}`}
            view={viewer}
            onClose={closeInspector}
            onReload={reload}
          />
        </Suspense>
      ) : null}
    </main>
  );
}

const element = document.getElementById('root');
if (!element) {
  throw new Error('Missing application root.');
}
const root = createRoot(element);
root.render(<App />);
const pagehide = (event: PageTransitionEvent): void => {
  if (!event.persisted) {
    root.unmount();
  }
};
window.addEventListener('pagehide', pagehide);
import.meta.hot?.dispose(() => {
  window.removeEventListener('pagehide', pagehide);
  root.unmount();
});

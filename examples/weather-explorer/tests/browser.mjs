import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { datasetModule, fixtureResponse, forecastResponse } from './fixture.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const server = await createServer({ root, server: { host: '127.0.0.1', port: 0 } });

await server.listen();

const browser = await chromium
  .launch({
    channel: process.env.VOXEL_BROWSER_CHANNEL ?? 'chrome',
    args: process.platform === 'darwin' ? ['--use-angle=metal'] : [],
  })
  .catch(async (error) => {
    await server.close();
    throw error;
  });

const forecastDates = Promise.withResolvers();

try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });

  page.setDefaultTimeout(15000);

  const errors = [];
  let requests = 0;
  let viewerModuleUrl;

  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (request) => {
    if (request.url().includes('/src/viewer.ts')) {
      viewerModuleUrl = request.url();
    }

    if (request.url().includes('/fixture.zarr/c/')) {
      requests++;
    }
  });
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.fulfill({
      json: {
        version: 8,
        sources: {},
        layers: [{ id: 'background', type: 'background', paint: { 'background-color': '#eee' } }],
      },
    }),
  );

  const url = server.resolvedUrls?.local[0];

  assert.ok(url);
  await page.route('**/src/datasets.ts', (route) =>
    route.fulfill({ body: datasetModule, contentType: 'application/javascript' }),
  );
  await page.route('**/fixture.zarr/**', (route) =>
    route.fulfill(
      fixtureResponse(new URL(route.request().url()).pathname.slice('/fixture.zarr'.length)),
    ),
  );
  const forecastChunks = [];
  let failForecastDates = false;

  await page.route('**/forecast.zarr/**', async (route) => {
    const path = new URL(route.request().url()).pathname.slice('/forecast.zarr'.length);

    if (path.includes('/c/')) {
      forecastChunks.push(path);
    }

    if (failForecastDates && path === '/init_time/zarr.json') {
      return route.fulfill({ status: 404 });
    }

    if (path === '/init_time/c/0') {
      await forecastDates.promise;
    }

    return route.fulfill(forecastResponse(path));
  });
  const idle = () =>
    page.waitForFunction(() => document.querySelector('#controls')?.dataset.state === 'ready');

  await page.goto(url);
  await page.waitForFunction(() => {
    const button = document.querySelector('#enable-slicing');

    return button && !button.disabled;
  });
  assert.equal(await page.locator('#controls').getAttribute('data-state'), 'loading');
  assert.equal(await page.getByLabel('Forecast date (UTC)', { exact: true }).isDisabled(), true);
  assert.match(await page.locator('#status').textContent(), /Loading/);
  assert.equal(await page.locator('#status svg').count(), 1);
  assert.equal(await page.getByText('Loading forecast dates…', { exact: true }).count(), 0);

  const panelWhileLoadingDates = await page.locator('#controls').boundingBox();

  forecastDates.resolve();
  await idle();
  assert.deepEqual(await page.locator('#controls').boundingBox(), panelWhileLoadingDates);
  assert.equal(await page.getByLabel('Dataset', { exact: true }).inputValue(), 'aifs-temperature');
  assert.deepEqual(await page.locator('#render-mode option').allTextContents(), ['Volume']);
  await page.locator('#stacked-time').waitFor();

  failForecastDates = true;
  await page.goto(url);
  await idle();
  assert.equal(await page.getByLabel('Forecast date (UTC)', { exact: true }).isDisabled(), true);
  assert.ok((await page.locator('#status').textContent()).trim());
  assert.equal(await page.locator('#status svg').count(), 0);
  failForecastDates = false;

  await page.goto(`${url}?dataset=helene`);
  await idle();
  await page.getByLabel('Dataset', { exact: true }).selectOption('helene');
  assert.equal(await page.locator('#controls').getAttribute('data-state'), 'ready');

  assert.equal(
    await page.getByRole('slider', { name: 'Density', exact: true }).getAttribute('aria-valuetext'),
    (await page.locator('#density-value').textContent()).trim(),
  );
  assert.equal(
    await page
      .getByRole('slider', { name: 'Exaggeration', exact: true })
      .getAttribute('aria-valuetext'),
    (await page.locator('#exaggeration-value').textContent()).trim(),
  );
  assert.ok(requests > 0, 'The example must read real generated Zarr chunks');
  assert.equal(await page.locator('#chunk-inspector').count(), 0);

  await page.waitForTimeout(300);

  const loadedRequests = requests;

  await page.getByRole('checkbox', { name: 'Chunk inspector', exact: true }).check();
  await page.locator('#debug-counters').waitFor();
  await page.waitForTimeout(300);
  assert.equal(requests, loadedRequests);

  const overview = page.locator('#chunk-overview');
  const captureOverview = () => overview.evaluate((canvas) => canvas.toDataURL());

  await page.evaluate(() => {
    const clear = CanvasRenderingContext2D.prototype.clearRect;
    const stroke = CanvasRenderingContext2D.prototype.stroke;
    const fillText = CanvasRenderingContext2D.prototype.fillText;

    window.inspectorDrawing = { clears: 0, outlineAlpha: 0 };
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y, ...args) {
      if (this.canvas.id === 'chunk-overview' && text === 'N') {
        const bounds = this.measureText(text);

        window.inspectorDrawing.north = {
          x,
          y,
          visible:
            x - bounds.actualBoundingBoxLeft >= 0 &&
            x + bounds.actualBoundingBoxRight <= this.canvas.clientWidth &&
            y - bounds.actualBoundingBoxAscent >= 0 &&
            y + bounds.actualBoundingBoxDescent <= this.canvas.clientHeight,
        };
      }

      return fillText.call(this, text, x, y, ...args);
    };
    CanvasRenderingContext2D.prototype.clearRect = function (...args) {
      if (this.canvas.id === 'chunk-overview' || this.canvas.id === 'chunk-outlines') {
        window.inspectorDrawing.clears++;
      }

      if (this.canvas.id === 'chunk-outlines') {
        window.inspectorDrawing.outlineAlpha = 0;
      }

      return clear.apply(this, args);
    };
    CanvasRenderingContext2D.prototype.stroke = function (...args) {
      if (this.canvas.id === 'chunk-outlines') {
        window.inspectorDrawing.outlineAlpha = Math.max(
          window.inspectorDrawing.outlineAlpha,
          this.globalAlpha,
        );
      }

      return stroke.apply(this, args);
    };
  });
  await page.waitForTimeout(350);
  assert.equal(
    await page.evaluate(() => window.inspectorDrawing.clears),
    0,
    'A settled inspector should not redraw while idle',
  );
  assert.equal(
    await page.getByRole('button', { name: '3D camera view' }).getAttribute('aria-pressed'),
    'true',
  );

  const camera2D = page.getByRole('button', { name: '2D camera view' });
  const camera3D = page.getByRole('button', { name: '3D camera view' });
  const buttonColors = (button) =>
    button.evaluate((element) => {
      const style = getComputedStyle(element);

      return { background: style.backgroundColor, text: style.color };
    });
  const activeColors = await buttonColors(camera3D);
  const inactiveColors = await buttonColors(camera2D);

  assert.notEqual(activeColors.background, inactiveColors.background);
  assert.notEqual(activeColors.text, inactiveColors.text);

  const perspectiveOverview = await captureOverview();

  await camera2D.click();
  await page.mouse.move(0, 0);
  await page.waitForTimeout(250);
  assert.equal(await camera2D.getAttribute('aria-pressed'), 'true');
  assert.equal(await camera3D.getAttribute('aria-pressed'), 'false');
  assert.deepEqual(await buttonColors(camera2D), activeColors);
  assert.deepEqual(await buttonColors(camera3D), inactiveColors);
  assert.equal(await page.evaluate(() => window.inspectorDrawing.north.visible), true);
  assert.notEqual(await captureOverview(), perspectiveOverview);
  await page.getByRole('button', { name: '3D camera view' }).click();
  await page.waitForTimeout(150);
  assert.equal(await page.evaluate(() => window.inspectorDrawing.north.visible), true);

  assert.equal(requests, loadedRequests, 'Changing overview mode must not fetch chunks');

  const northBeforeRotation = await page.evaluate(() => window.inspectorDrawing.north);
  const overviewBeforeRotation = await captureOverview();

  await page.mouse.move(800, 500);
  await page.mouse.down({ button: 'right' });
  await page.mouse.move(1000, 520, { steps: 10 });
  await page.mouse.up({ button: 'right' });
  await page.waitForTimeout(300);
  assert.notEqual(await captureOverview(), overviewBeforeRotation);
  assert.deepEqual(
    await page.evaluate(() => window.inspectorDrawing.north),
    northBeforeRotation,
    'The fixed overview must keep geographic north steady while the map rotates',
  );
  await page.mouse.move(1000, 520);
  await page.mouse.down({ button: 'right' });
  await page.mouse.move(800, 500, { steps: 10 });
  await page.mouse.up({ button: 'right' });
  await page.waitForTimeout(200);
  await idle();
  const requestsAfterRotation = requests;

  await page.getByLabel('Chunk', { exact: true }).selectOption('0,0,0,0');
  await page.locator('#debug-details').waitFor();
  await page.getByRole('checkbox', { name: 'Outlines', exact: true }).uncheck();
  await page.waitForTimeout(150);
  assert.equal(
    await page.locator('#chunk-outlines').evaluate((canvas) => {
      const context = canvas.getContext('2d');

      return context
        .getImageData(0, 0, canvas.width, canvas.height)
        .data.some((value) => value !== 0);
    }),
    false,
  );
  await page.getByRole('checkbox', { name: 'Outlines', exact: true }).check();
  await page.getByRole('button', { name: 'Close chunk inspector' }).click();
  assert.equal(await page.locator('#chunk-outlines').count(), 0);
  await page.waitForFunction(() => document.activeElement?.id === 'show-inspector');
  await page.getByRole('checkbox', { name: 'Chunk inspector', exact: true }).check();
  await page.locator('#debug-counters').waitFor();
  assert.equal(requests, requestsAfterRotation);

  await page.getByLabel('Chunk', { exact: true }).selectOption('0,0,0,0');

  const time = page.getByRole('slider', { name: 'Time', exact: true });

  await time.focus();
  await time.press('ArrowRight');
  await idle();
  assert.equal(await time.getAttribute('aria-valuenow'), '1');
  await page.waitForFunction(() => document.querySelector('#debug-chunk')?.value === '');
  assert.equal(await page.locator('#debug-details').count(), 0);
  assert.ok(
    await page.evaluate(() => window.inspectorDrawing.outlineAlpha > 0.5),
    'A missing chunk selection must not dim the next frame',
  );
  await time.focus();
  await time.press('ArrowRight');
  await page.waitForFunction(() => document.querySelector('#time')?.textContent?.includes('02:00'));
  await idle();

  const beforeZoom = requests;
  const controlsBeforeZoom = await page
    .getByRole('checkbox', { name: 'Outlines', exact: true })
    .boundingBox();
  const beforeZoomOverview = await captureOverview();

  await page.mouse.move(800, 500);
  await page.mouse.wheel(0, -200);
  await page.waitForTimeout(600);
  await idle();
  assert.equal(requests, beforeZoom, 'Zooming into cached chunks should reuse them');
  assert.equal(
    (await page.getByRole('checkbox', { name: 'Outlines', exact: true }).boundingBox()).y,
    controlsBeforeZoom.y,
    'Reusing an assembled view must not shift the controls',
  );
  assert.notEqual(
    await captureOverview(),
    beforeZoomOverview,
    'The camera overview must follow the live view',
  );

  const countersBeforeStatus = await page.locator('#debug-counters').boundingBox();

  await page.getByRole('checkbox', { name: 'Freeze inspector', exact: true }).check();
  assert.equal(
    (await page.locator('#debug-counters').boundingBox()).y,
    countersBeforeStatus.y,
    'Selection status must not shift the controls',
  );

  const frozenCounters = await page.locator('#debug-counters').textContent();

  await page.mouse.move(800, 500);
  await page.mouse.wheel(0, 200);
  await page.waitForTimeout(600);
  await idle();
  await page.getByText('Chunk selection frozen', { exact: true }).waitFor();
  assert.equal(await page.getByText('Updating chunk selection…', { exact: true }).count(), 0);
  assert.equal(await page.locator('#debug-counters').textContent(), frozenCounters);
  await page.getByRole('checkbox', { name: 'Freeze inspector', exact: true }).uncheck();
  await page.getByText('Chunk selection frozen', { exact: true }).waitFor({ state: 'hidden' });

  const beforeReload = requests;

  const cacheReuse = await page.evaluate(async () => {
    const { RemoteSources } = await import('/src/remote-sources.ts');
    let reads = 0;
    const sources = new RemoteSources(async (request) => {
      reads++;

      return request.url.endsWith('/missing/zarr.json')
        ? new Response(null, { status: 404 })
        : new Response(new Uint8Array([1, 2, 3]));
    });
    const first = sources.get('https://fixture.invalid/shared.zarr');
    const second = sources.get('https://fixture.invalid/shared.zarr');
    const store = await first();
    const bytes = await store.get('/values/c/0');

    await (await second()).get('/values/c/0');

    const reused = reads === 1 && first === second && bytes.byteLength === 3;

    await store.get('/missing/zarr.json');
    const missing = await store.get('/missing/zarr.json');
    const missingReused = missing === undefined && reads === 2;

    sources.clear();
    await (await sources.get('https://fixture.invalid/shared.zarr')()).get('/values/c/0');
    sources.dispose();

    let disposed = false;

    try {
      await first();
    } catch {
      disposed = true;
    }

    return { reused, missingReused, refreshed: reads === 3, disposed };
  });

  assert.deepEqual(cacheReuse, {
    reused: true,
    missingReused: true,
    refreshed: true,
    disposed: true,
  });

  await page.getByRole('button', { name: 'Clear cache and reload' }).click();
  await page.waitForFunction(
    () => Number(document.querySelector('#chunk-inspector')?.getAttribute('data-selected')) > 0,
  );
  await idle();
  assert.ok(requests > beforeReload, 'Reload must fetch a fresh reader');
  await page.getByRole('checkbox', { name: 'Slow requests' }).check();
  await page.getByRole('button', { name: 'Clear cache and reload' }).click();
  await page.getByRole('checkbox', { name: 'Slow requests' }).uncheck();
  await idle();
  assert.equal((await page.locator('#status').textContent()).trim(), '');
  await time.press('Home');
  await idle();

  const track = await page.locator('#hour').boundingBox();

  assert.ok(track);
  await page.mouse.move(track.x + 8, track.y + track.height / 2);
  await page.mouse.down();
  await page.mouse.move(track.x + track.width - 8, track.y + track.height / 2, { steps: 8 });
  await page.mouse.up();
  await idle();
  assert.equal(await time.getAttribute('aria-valuenow'), '3');
  await time.press('ArrowLeft');
  await idle();
  assert.equal(await time.getAttribute('aria-valuenow'), '2');
  await page.getByLabel('Render mode', { exact: true }).selectOption('cells');
  await idle();

  const cachedRequests = requests;

  await page.getByRole('button', { name: 'Slice', exact: true }).click();
  await page.locator('.slice-face').first().waitFor();

  const face = page.locator('.slice-face').last();
  const originalCut = Number(await face.getAttribute('aria-valuenow'));

  await face.focus();
  await face.press(originalCut === 0 ? 'ArrowRight' : 'ArrowLeft');
  assert.notEqual(Number(await face.getAttribute('aria-valuenow')), originalCut);
  await page.getByRole('button', { name: 'Reset slices', exact: true }).click();

  const grab = await page.locator('.slice-face').evaluateAll((faces) => {
    for (const polygon of faces.toReversed()) {
      const points = [...polygon.points];
      const x = points.reduce((sum, point) => sum + point.x, 0) / points.length;
      const y = points.reduce((sum, point) => sum + point.y, 0) / points.length;

      if (document.elementFromPoint(x, y) === polygon) {
        return { x, y };
      }
    }
  });

  assert.ok(grab, 'A visible slice face must be reachable by the pointer');
  await page.mouse.move(grab.x, grab.y);
  await page.mouse.down();
  await page.mouse.move(1430, 990, { steps: 5 });
  assert.equal(await page.locator('.slice-faces.is-dragging').count(), 1);
  await page.mouse.move(grab.x + 15, grab.y + 15, { steps: 5 });
  assert.equal(await page.locator('.slice-faces.is-dragging').count(), 1);
  await page.mouse.up();
  assert.equal(await page.locator('.slice-faces.is-dragging').count(), 0);
  await page.getByRole('button', { name: 'Reset slices', exact: true }).click();
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  assert.equal(requests, cachedRequests, 'Cell cuts must reuse the prepared grid');
  await page.getByLabel('Render mode', { exact: true }).selectOption('volume');
  await idle();
  assert.equal(requests, cachedRequests, 'Mode switching must reuse native chunks');
  await page.getByLabel('Render mode', { exact: true }).selectOption('isosurface');
  await page.getByRole('slider', { name: 'Isovalue', exact: true }).press('ArrowRight');
  assert.equal(
    await page
      .getByRole('slider', { name: 'Isovalue', exact: true })
      .getAttribute('aria-valuetext'),
    (await page.locator('#isovalue-value').textContent()).trim(),
  );
  await page.setViewportSize({ width: 1440, height: 600 });
  await page.waitForTimeout(150);

  const compactInspector = await page.locator('#chunk-inspector').evaluate((panel) => ({
    bottom: panel.getBoundingClientRect().bottom,
    needsScroll: panel.scrollHeight > panel.clientHeight,
  }));

  assert.ok(compactInspector.bottom <= 600 - 16);
  assert.equal(compactInspector.needsScroll, false);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(150);
  await idle();

  const narrow = await page.locator('#chunk-inspector').boundingBox();

  assert.ok(narrow && narrow.x >= 0 && narrow.x + narrow.width <= 390);
  assert.ok(narrow.y + narrow.height <= 844 - 16);

  const chunkPicker = await page.getByLabel('Chunk', { exact: true }).boundingBox();
  const clearCache = await page
    .getByRole('button', { name: 'Clear cache and reload' })
    .boundingBox();

  assert.ok(chunkPicker && clearCache);
  assert.ok(
    Math.abs(chunkPicker.y + chunkPicker.height / 2 - clearCache.y - clearCache.height / 2) < 1,
  );
  assert.ok(chunkPicker.x + chunkPicker.width <= clearCache.x);
  assert.ok(clearCache.x + clearCache.width <= narrow.x + narrow.width);

  assert.equal((await page.locator('#status').textContent()).trim(), '');
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole('button', { name: 'Close chunk inspector' }).click();
  assert.ok(viewerModuleUrl);
  await page.evaluate(async (moduleUrl) => {
    const { ExampleViewer } = await import(moduleUrl);
    const original = ExampleViewer.prototype.getReader;
    let opened = false;

    ExampleViewer.prototype.getReader = function () {
      const reader = original.call(this);

      return opened && reader
        ? Object.assign(Object.create(reader), {
            getDebugState: undefined,
          })
        : undefined;
    };
    window.openCustomReader = () => {
      opened = true;
    };
    window.restoreReader = () => {
      ExampleViewer.prototype.getReader = original;
    };
  }, viewerModuleUrl);
  await page.getByRole('checkbox', { name: 'Chunk inspector', exact: true }).check();
  await page.getByText('Waiting for chunks', { exact: true }).waitFor();
  await page.evaluate(() => window.openCustomReader());
  await page.getByText('This reader does not expose chunk diagnostics', { exact: true }).waitFor();
  await page.evaluate(() => window.restoreReader());

  await page.locator('#debug-counters').waitFor();
  await page.getByLabel('Chunk', { exact: true }).selectOption({ index: 1 });
  await page.evaluate(async (moduleUrl) => {
    const { ExampleViewer } = await import(moduleUrl);
    const original = ExampleViewer.prototype.getReader;

    window.chunkDetails = 'Initial diagnostic details';
    ExampleViewer.prototype.getReader = function () {
      const reader = original.call(this);

      return (
        reader &&
        Object.assign(Object.create(reader), {
          getDebugState() {
            const debug = reader.getDebugState();

            return (
              debug && {
                ...debug,
                chunks: debug.chunks.map((chunk) => ({ ...chunk, details: window.chunkDetails })),
              }
            );
          },
        })
      );
    };
    window.restoreDiagnosticReader = () => {
      ExampleViewer.prototype.getReader = original;
    };
  }, viewerModuleUrl);
  await page.waitForFunction(() =>
    document.querySelector('#debug-details')?.textContent.includes('Initial diagnostic details'),
  );
  await page.evaluate(() => {
    window.chunkDetails = 'Updated diagnostic details';
  });
  await page.waitForFunction(() =>
    document.querySelector('#debug-details')?.textContent.includes('Updated diagnostic details'),
  );
  await page.evaluate(() => window.restoreDiagnosticReader());

  await page.goto(`${url}?dataset=helene&adaptive=1`);
  await idle();
  await page.evaluate(async (moduleUrl) => {
    const { ExampleViewer } = await import(moduleUrl);
    const getReader = ExampleViewer.prototype.getReader;

    ExampleViewer.prototype.getReader = function () {
      window.adaptiveViewer = this;
      return getReader.call(this);
    };
  }, viewerModuleUrl);
  await page.getByRole('checkbox', { name: 'Chunk inspector', exact: true }).check();
  await page.waitForFunction(() => Boolean(window.adaptiveViewer?.getReader().getDebugState()));
  assert.ok(
    await page.evaluate(() => {
      const chunks = window.adaptiveViewer.getReader().getDebugState().chunks;

      return (
        chunks.length > 1 &&
        new Set(chunks.map((chunk) => JSON.stringify([chunk.min, chunk.max]))).size > 1
      );
    }),
  );

  const beforeExaggeration = await page
    .locator('#chunk-outlines')
    .evaluate((canvas) => canvas.toDataURL());

  await page.getByRole('slider', { name: 'Exaggeration', exact: true }).press('End');
  await page.waitForTimeout(200);
  await idle();
  assert.notEqual(
    await page.locator('#chunk-outlines').evaluate((canvas) => canvas.toDataURL()),
    beforeExaggeration,
  );
  assert.ok(
    await page.evaluate(() => {
      const view = window.adaptiveViewer;
      const reader = view.getReader();
      const debug = reader.getDebugState();
      const matrix = view.getVolumeToClip(debug.geometry);

      return (
        matrix.every((value, index) => Math.abs(value - debug.volumeToClip[index]) < 1e-8) &&
        Math.abs(view.frame.spacing[2] - reader.geometry.spacing[2]) < 1e-12
      );
    }),
  );
  await page.evaluate(() => {
    const view = window.adaptiveViewer;
    const camera = view.getView();

    view.setView({ ...camera, zoom: camera.zoom + -6 });
  });
  await page.waitForTimeout(200);
  await idle();

  const coarseStep = await page.evaluate(() => window.adaptiveViewer.grid.region.step[0]);

  assert.ok(coarseStep > 1, 'A distant view should prepare fewer samples');

  for (const pitch of [46, 50, 48]) {
    await page.evaluate((pitch) => {
      const view = window.adaptiveViewer;

      view.setView({ ...view.getView(), pitch });
    }, pitch);
    await page.waitForTimeout(200);
    await idle();
    assert.equal(
      await page.evaluate(() => window.adaptiveViewer.grid.region.step[0]),
      coarseStep,
      'Small distant pitch changes should retain sampling density',
    );
  }

  await page.evaluate(() => {
    const view = window.adaptiveViewer;
    const camera = view.getView();

    view.setView({ ...camera, zoom: camera.zoom + 6 });
  });
  await page.waitForTimeout(200);
  await idle();
  assert.ok((await page.evaluate(() => window.adaptiveViewer.grid.region.step[0])) < coarseStep);

  const beforeModeSwitch = requests;

  await page.getByLabel('Render mode', { exact: true }).selectOption('cells');
  await page.waitForTimeout(200);
  await idle();
  await page.getByLabel('Render mode', { exact: true }).selectOption('volume');
  await page.waitForTimeout(200);
  await idle();
  assert.equal(requests, beforeModeSwitch, 'Adaptive mode switches should share source chunks');
  await page.evaluate(() => {
    const view = window.adaptiveViewer;
    const camera = view.getView();

    view.setView({ ...camera, zoom: camera.zoom + -2 });
  });
  await page.waitForTimeout(250);
  await idle();
  await page.getByRole('button', { name: 'Slice', exact: true }).click();
  await page.locator('.slice-face').first().waitFor();
  await page.waitForFunction(() =>
    window.adaptiveViewer.deck.layerManager
      .getLayers()
      .filter((layer) => !layer.isComposite && layer.props.volume)
      .every((layer) => !layer.props.showBounds),
  );

  const referenceOutline = await page
    .locator('.slice-outline')
    .evaluateAll((faces) => faces.map((face) => face.getAttribute('points')).sort());

  assert.deepEqual(
    await page
      .locator('.slice-face')
      .evaluateAll((faces) => faces.map((face) => face.getAttribute('points')).sort()),
    referenceOutline,
    'Uncut slice faces must reach the full source outline',
  );
  assert.ok(
    await page.evaluate(() =>
      window.adaptiveViewer.deck.layerManager
        .getLayers()
        .filter((layer) => !layer.isComposite && layer.props.volume)
        .every((layer) => !layer.props.showBounds),
    ),
    'Slicing must not also show the cropped texture outline',
  );

  const endpoints = await page.locator('.slice-face').evaluateAll((faces) => {
    const view = window.adaptiveViewer;
    const matrix = view.getVolumeToClip(view.getReader().geometry);
    const viewport = view.getViewport();
    const project = (point) => {
      const clip = matrix.transform([...point, 1]);

      return [
        viewport.x + ((clip[0] / clip[3] + 1) * viewport.width) / 2,
        viewport.y + ((1 - clip[1] / clip[3]) * viewport.height) / 2,
      ];
    };

    for (const polygon of faces.toReversed()) {
      const axis = ['Longitude', 'Latitude', 'Elevation'].findIndex((name) =>
        polygon.getAttribute('aria-label').startsWith(name),
      );
      const fraction =
        Number(polygon.getAttribute('aria-valuenow')) / view.getReader().geometry.dimensions[axis];
      const point = [0.5, 0.5, 0.5];

      point[axis] = fraction;

      const [x, y] = project(point);

      if (document.elementFromPoint(x, y) !== polygon) {
        continue;
      }

      point[axis] = 1 - fraction;

      const [targetX, targetY] = project(point);

      return {
        x,
        y,
        endX: x + (targetX - x) * 1.03,
        endY: y + (targetY - y) * 1.03,
        axis,
        side: fraction,
      };
    }
  });

  assert.ok(endpoints, 'A slice face must be available for an endpoint drag');
  await page.mouse.move(endpoints.x, endpoints.y);
  await page.mouse.down();
  await page.mouse.move(endpoints.endX, endpoints.endY, { steps: 10 });
  assert.equal(
    await page.evaluate(
      ({ axis, side }) => window.adaptiveViewer.settings.clipBounds[axis + side * 3],
      endpoints,
    ),
    1 - endpoints.side,
    'Dragging through the opposite outline must reach the endpoint',
  );
  assert.deepEqual(
    await page
      .locator('.slice-outline')
      .evaluateAll((faces) => faces.map((face) => face.getAttribute('points')).sort()),
    referenceOutline,
    'The reference outline must stay fixed during a cut',
  );
  await page.mouse.move(endpoints.x, endpoints.y, { steps: 10 });
  await page.mouse.up();
  assert.ok(
    Math.abs(
      (await page.evaluate(
        ({ axis, side }) => window.adaptiveViewer.settings.clipBounds[axis + side * 3],
        endpoints,
      )) - endpoints.side,
    ) < 0.002,
    'The same drag must return to its original endpoint',
  );
  await page.getByRole('button', { name: 'Done', exact: true }).click();

  await page.goto(`${url}?dataset=aifs-temperature`);
  await idle();
  await page.evaluate(async (moduleUrl) => {
    const { ExampleViewer } = await import(moduleUrl);
    const getReader = ExampleViewer.prototype.getReader;

    ExampleViewer.prototype.getReader = function () {
      window.stackedViewer = this;
      return getReader.call(this);
    };
  }, viewerModuleUrl);
  assert.match(await page.locator('#stacked-time').textContent(), /8 Oct 2024.*00:00 UTC/);
  assert.equal(await page.getByRole('slider', { name: 'Time', exact: true }).count(), 0);
  await page.getByRole('slider', { name: 'Stack spacing', exact: true }).waitFor();

  assert.deepEqual(await page.locator('#render-mode option').allTextContents(), ['Volume']);
  await page.getByLabel('Render mode', { exact: true }).selectOption('volume');
  await idle();
  await page.getByRole('button', { name: 'Slice', exact: true }).click();

  await page.waitForFunction(() =>
    window.stackedViewer?.deck.layerManager
      .getLayers()
      .some((layer) => layer.state?.displayed?.kind === 'volume'),
  );

  const cuts = page.getByRole('slider', { name: 'Forecast time slice face', exact: true });
  const labels = await cuts.evaluateAll((faces) =>
    faces.map((face) => face.getAttribute('aria-valuetext')),
  );

  assert.ok(labels.length > 0);
  assert.ok(labels.every((label) => /Oct 2024.*UTC/.test(label)));
  const times = await page.evaluate(async () => {
    const { formatStackedTime } = await import('/src/time-labels.ts');
    const { datasets } = await import('/src/datasets.ts');
    const stack = datasets['aifs-temperature'].stackedTime;

    return [-500, 0, 1000, 15000, 15500].map((meters) => formatStackedTime(stack, meters));
  });

  assert.deepEqual(times, [
    '8 Oct 2024, 00:00 UTC',
    '8 Oct 2024, 00:00 UTC',
    '8 Oct 2024, 06:00 UTC',
    '11 Oct 2024, 18:00 UTC',
    '11 Oct 2024, 18:00 UTC',
  ]);
  const before = await cuts.first().getAttribute('aria-valuetext');

  await cuts.first().focus();
  await cuts.first().press('ArrowRight');
  await cuts.first().press('ArrowRight');
  if ((await cuts.first().getAttribute('aria-valuetext')) === before) {
    await cuts.first().press('ArrowLeft');
    await cuts.first().press('ArrowLeft');
  }
  assert.notEqual(await cuts.first().getAttribute('aria-valuetext'), before);
  await page.getByRole('button', { name: 'Reset slices', exact: true }).click();
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  const cameraBeforeRun = await page.evaluate(() => {
    window.forecastReader = window.stackedViewer.getReader();

    return window.stackedViewer.getView();
  });
  const forecastDate = page.getByLabel('Forecast date (UTC)', { exact: true });
  const forecastRun = page.getByLabel('Run (UTC)', { exact: true });

  await forecastDate.fill('2024-10-09');
  await idle();
  assert.match(await page.locator('#stacked-time').textContent(), /9 Oct 2024, 00:00 UTC/);
  assert.ok(forecastChunks.some((path) => path.startsWith('/temperature_2m/c/3/')));
  assert.deepEqual(await forecastRun.locator('option').allTextContents(), ['00:00']);
  await forecastDate.fill('2024-10-08');
  await idle();
  await forecastRun.selectOption({ label: '06:00' });
  await idle();
  assert.match(await page.locator('#stacked-time').textContent(), /8 Oct 2024, 06:00 UTC/);
  assert.ok(forecastChunks.some((path) => path.startsWith('/temperature_2m/c/2/')));
  assert.deepEqual(await page.evaluate(() => window.stackedViewer.getView()), cameraBeforeRun);
  assert.equal(
    await page.evaluate(() => window.forecastReader === window.stackedViewer.getReader()),
    true,
    'Forecast run changes must retain the opened reader and its decoded chunk cache',
  );
  await page.getByLabel('Dataset', { exact: true }).selectOption('helene');
  await idle();
  assert.equal(await forecastDate.count(), 0);

  for (const id of ['gefs-wind', 'gefs-temperature', 'gefs-humidity']) {
    await page.getByLabel('Dataset', { exact: true }).selectOption(id);
    await idle();
    await forecastDate.fill('2024-10-09');
    await idle();
    assert.match(await page.locator('#time').textContent(), /Oct 9.*00:00/);
    const hour = page.getByRole('slider', { name: 'Time', exact: true });

    await hour.focus();
    await hour.press('ArrowRight');
    await idle();
    assert.match(await page.locator('#time').textContent(), /Oct 9.*03:00/);
    assert.deepEqual(
      await page.evaluate(() => ({
        run: window.stackedViewer.settings.forecastRunIndex,
        fixed: window.stackedViewer.settings.dataset.sourceOptions.fixedDimensionIndices,
      })),
      { run: 3, fixed: { 0: 1, 1: 1 } },
    );
    assert.equal(await page.locator('#render-mode option').count(), 1);
  }
  assert.ok(forecastChunks.some((path) => path.startsWith('/pressure_level/temperature/c/3/1/1/')));

  const touch = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });

  touch.setDefaultTimeout(15000);
  await touch.route('**/*', async (route) => {
    if (route.request().resourceType() === 'document') {
      const response = await route.fetch();

      await route.fulfill({
        response,
        body: (await response.text()).replace('id="root"', 'id="old-root"'),
      });
    } else if (route.request().url().startsWith('https://tiles.openfreemap.org/')) {
      await route.fulfill({ json: { version: 8, sources: {}, layers: [] } });
    } else {
      await route.continue();
    }
  });
  await touch.route('**/src/datasets.ts', (route) =>
    route.fulfill({ body: datasetModule, contentType: 'application/javascript' }),
  );
  await touch.route('**/fixture.zarr/**', (route) =>
    route.fulfill(
      fixtureResponse(new URL(route.request().url()).pathname.slice('/fixture.zarr'.length)),
    ),
  );
  await touch.goto(`${url}?dataset=helene`);
  await touch.getByRole('region', { name: 'Visualization controls' }).waitFor();
  assert.equal(
    await touch.locator('#root').count(),
    1,
    'Startup recovers from a missing mount element',
  );
  assert.equal(await touch.evaluate(() => matchMedia('(pointer: coarse)').matches), true);

  for (const label of ['Dataset', 'Render mode']) {
    const bounds = await touch.getByLabel(label, { exact: true }).boundingBox();

    assert.ok(bounds && bounds.height >= 48, 'Touch selects should retain a 48px target');
  }

  await touch.getByRole('checkbox', { name: 'Chunk inspector', exact: true }).check();
  await touch.locator('#debug-counters').waitFor();
  await touch.getByLabel('Chunk', { exact: true }).selectOption({ index: 1 });
  await touch.setViewportSize({ width: 320, height: 568 });
  await touch.waitForTimeout(150);

  const touchInspector = await touch.locator('#chunk-inspector').evaluate((panel) => ({
    bottom: panel.getBoundingClientRect().bottom,
    scrolls: panel.scrollHeight > panel.clientHeight || panel.scrollWidth > panel.clientWidth,
    previewHeight: panel.querySelector('canvas').getBoundingClientRect().height,
  }));

  assert.ok(touchInspector.bottom <= 568 - 16);
  assert.equal(touchInspector.scrolls, false);
  assert.ok(
    touchInspector.previewHeight >= 64,
    'The preview must stay visible on short touch screens',
  );

  await touch.close();
  assert.deepEqual(errors, []);
  console.log('Weather explorer inspector, controls, cache reuse and frame selection passed');
} finally {
  forecastDates.resolve();
  await browser.close();
  await server.close();
}

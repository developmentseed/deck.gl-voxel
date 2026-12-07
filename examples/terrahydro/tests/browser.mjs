import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const root = fileURLToPath(new URL('..', import.meta.url));
const server = await createServer({
  root,
  define: {
    'import.meta.env.VITE_ZARR_URL': JSON.stringify('https://example.invalid/forecast.zarr'),
  },
  cacheDir: 'node_modules/.vite-browser-tests',
  server: { host: '127.0.0.1', port: 0 },
});
await server.listen();
const browser = await chromium.launch({
  channel: process.env.VOXEL_BROWSER_CHANNEL ?? 'chrome',
  args: process.platform === 'darwin' ? ['--use-angle=metal'] : [],
});

try {
  const page = await browser.newPage({
    viewport: { width: 1280, height: 900 },
    deviceScaleFactor: 2,
  });
  const errors = [];
  const chunkReads = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('https://tiles.openfreemap.org/**', (route) =>
    route.fulfill({
      json: { version: 8, sources: {}, layers: [] },
    }),
  );
  await page.route('**/src/datasets.ts', async (route) => {
    const response = await route.fetch();
    const body = (await response.text())
      .replace(/start:\s*\[\s*392,\s*16,\s*0\s*\]/, 'start: [440, 80, 0]')
      .replace(/end:\s*\[\s*584,\s*292,\s*FORECAST_COUNT\s*\]/, 'end: [456, 96, FORECAST_COUNT]');
    await route.fulfill({ response, body, contentType: 'application/javascript' });
  });
  await page.route(/\/forecast\.zarr\//, (route) => {
    const path = new URL(route.request().url()).pathname.split('.zarr/')[1];
    if (path === '.zgroup') {
      return route.fulfill({ json: { zarr_format: 2 } });
    }
    if (path === '.zattrs' || path?.endsWith('/.zattrs')) {
      return route.fulfill({ json: {} });
    }
    if (path?.endsWith('/.zarray')) {
      return route.fulfill({
        json: {
          zarr_format: 2,
          shape: [49, 601, 1440],
          chunks: [7, 8, 8],
          dtype: '<f4',
          compressor: null,
          filters: null,
          order: 'C',
          fill_value: 'NaN',
        },
      });
    }
    const match = /^([^/]+)\/(\d+)\.(\d+)\.(\d+)$/.exec(path ?? '');
    if (!match) {
      return route.fulfill({ status: 404 });
    }
    chunkReads.push(path);
    const [, field, cz, cy, cx] = match;
    const values = Float32Array.from({ length: 7 * 8 * 8 }, (_, index) => {
      const x = Number(cx) * 8 + (index % 8);
      const y = Number(cy) * 8 + (Math.floor(index / 8) % 8);
      const z = Number(cz) * 7 + Math.floor(index / 64);
      return (field === 'NEE' ? -0.5 : 0) + 0.3 + 0.2 * Math.sin(x * 0.3 + y * 0.2 + z * 0.1);
    });
    return route.fulfill({
      body: Buffer.from(values.buffer),
      contentType: 'application/octet-stream',
    });
  });
  const url = server.resolvedUrls?.local[0];
  assert.ok(url);
  await page.goto(url);
  const idle = () =>
    page.waitForFunction(() => document.querySelector('#controls')?.dataset.state === 'ready');
  await idle();
  assert.equal(await page.getByRole('alert').count(), 0);
  assert.equal(await page.locator('#variable option').count(), 6);
  assert.ok(chunkReads.length > 0, 'Reads south-first Zarr v2 scalar chunks');
  const dimensions = () =>
    page.locator('#volume').evaluate((canvas) => ({
      width: canvas.width,
      height: canvas.height,
      cssWidth: canvas.clientWidth,
      cssHeight: canvas.clientHeight,
    }));
  const first = await dimensions();
  assert.equal(first.width, first.cssWidth, 'Starts at CSS pixel resolution on a 2x display');
  const readsBeforeStyle = chunkReads.length;
  await page.getByRole('slider', { name: 'Forecast through', exact: true }).press('Home');
  await page.getByRole('slider', { name: 'Density', exact: true }).press('ArrowRight');
  await idle();
  assert.equal(chunkReads.length, readsBeforeStyle, 'Density and clipping reuse decoded chunks');
  await page.getByRole('checkbox', { name: 'Chunk inspector', exact: true }).check();
  await page.locator('#debug-counters').waitFor();
  assert.match((await page.locator('#debug-counters').textContent()) ?? '', /CPU cache/);
  await page.getByRole('button', { name: 'Close chunk inspector', exact: true }).click();
  await page.getByRole('slider', { name: 'Forecast through', exact: true }).press('End');
  for (const field of ['ET', 'LE', 'NEE', 'streamflow', 'swe']) {
    await page.locator('#variable').selectOption(field);
    await idle();
    assert.equal(await page.getByRole('alert').count(), 0, field);
    assert.ok(
      chunkReads.some((path) => path.startsWith(`${field}/`)),
      `Reads ${field}`,
    );
  }
  assert.deepEqual(errors, []);
  console.log(
    'TERRAHydro: all six variables, configured source, south-first Zarr v2, CSS pixel resolution, clipping, density, adaptive loading and inspector passed.',
  );
} finally {
  await browser.close();
  await server.close();
}

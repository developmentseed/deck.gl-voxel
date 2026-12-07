import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';

/** Missing Zarr keys must return 404 rather than the HTML fallback used by single-page routers. */
export default defineConfig({ appType: 'mpa', plugins: [tailwindcss()] });

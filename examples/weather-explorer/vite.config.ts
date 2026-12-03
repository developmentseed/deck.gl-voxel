import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';

// The published GRIB decoder uses shared WebAssembly memory.
const headers = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

export default defineConfig({
  plugins: [tailwindcss()],
  server: { headers },
  preview: { headers },
  optimizeDeps: { exclude: ['@mattnucc/gribberish-wasm32-wasi'] },
  worker: { format: 'es' },
});

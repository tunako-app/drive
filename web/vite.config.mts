import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// Builds the SPA into web/dist, which the Nest app serves (the kit's `bootstrap` handles the SPA
// fallback). The SPA reads its runtime settings from /config.json, so one build runs anywhere.
const root = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  root,
  publicDir: 'public', // favicon.svg, copied from @tunako/ui by `npm run icon`
  plugins: [react()],
  resolve: { dedupe: ['react', 'react-dom', '@tanstack/react-query'] },
  build: { outDir: 'dist', emptyOutDir: true },
  server: { port: 5173, proxy: { '/api': 'http://127.0.0.1:5103', '/config.json': 'http://127.0.0.1:5103' } },
});

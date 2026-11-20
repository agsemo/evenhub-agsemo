import { defineConfig } from 'vite';
import { normalizeApiBase } from './src/config.ts';

// The API base is fixed at build time. It is baked into the bundle and, through
// scripts/stamp-manifest.ts, into the network whitelist of the packaged manifest.
const apiBase = normalizeApiBase(process.env.AGSEMO_API_BASE);

export default defineConfig({
  define: {
    __API_BASE__: JSON.stringify(apiBase),
  },
  server: { host: true, port: 5173 },
  build: { target: 'esnext' },
});

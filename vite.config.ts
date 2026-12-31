import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// The host stays as the browser sent it, so the server can tell the page is its own.
const api = { target: 'http://127.0.0.1:4600', changeOrigin: false };
export default defineConfig({
  root: 'web',
  plugins: [react()],
  build: { outDir: '../dist', emptyOutDir: true },
  server: { port: 4601, host: '127.0.0.1', proxy: { '/api': api, '/attachments': api, '/trace-viewer': api } },
});

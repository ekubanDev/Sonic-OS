/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  // Same-origin proxy: the browser only ever talks to the Vite origin, so the
  // SameSite=Strict refresh cookie works without any CORS configuration.
  // 5180: avoids the default 5173/5174, which other local projects use.
  // strictPort fails loudly instead of silently drifting to another port,
  // which would break email links built from APP_WEB_URL.
  server: { port: 5180, strictPort: true, proxy: { '/api': 'http://127.0.0.1:3000' } },
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    css: false,
    restoreMocks: true,
  },
});

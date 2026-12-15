/// <reference types="vitest/config" />
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';

// https://vite.dev/config/
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { storybookTest } from '@storybook/addon-vitest/vitest-plugin';
import { playwright } from '@vitest/browser-playwright';
const dirname = path.dirname(fileURLToPath(import.meta.url));

// More info at: https://storybook.js.org/docs/next/writing-tests/integrations/vitest-addon
export default defineConfig({
  // Relative paths, so node server.mjs can serve the build from /app/dist/.
  base: './',
  plugins: [react(), tailwindcss()],
  // The tank picture comes from the repo's docs/images.
  // /api goes to node server.mjs, which runs the assistant. MARBLER_SERVER picks its address.
  server: {
    fs: { allow: ['..'] },
    proxy: {
      '/api': { target: process.env.MARBLER_SERVER || 'http://127.0.0.1:8000', ws: true },
      '/mcp': process.env.MARBLER_SERVER || 'http://127.0.0.1:8000',
    },
  },
  test: {
    projects: [{
      extends: true,
      plugins: [
      // The plugin will run tests for the stories defined in your Storybook config
      // See options at: https://storybook.js.org/docs/next/writing-tests/integrations/vitest-addon#storybooktest
      storybookTest({
        configDir: path.join(dirname, '.storybook')
      })],
      test: {
        name: 'storybook',
        browser: {
          enabled: true,
          headless: true,
          provider: playwright({}),
          instances: [{
            browser: 'chromium'
          }]
        }
      }
    }]
  }
});
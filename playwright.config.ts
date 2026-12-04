import { API_ORIGIN, API_PORT, WEB_ORIGIN, WEB_PORT } from './e2e/fixtures/apiOrigin';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { defineConfig, devices } from '@playwright/test';

// Never read or mutate the developer's default data/documents library.
const dataRoot = mkdtempSync(path.join(os.tmpdir(), 'docxcraft-e2e-'));
process.once('exit', () => rmSync(dataRoot, { recursive: true, force: true }));

export default defineConfig({
  testDir: './e2e',
  // Hosted scenarios require their own authenticated API and local AI provider.
  testIgnore: ['**/auth.passphrase.spec.ts', '**/auth.hosted.spec.ts', '**/ai-workflow.spec.ts'],
  timeout: 30_000,
  expect: { timeout: 10_000 },
  // The editor and its local API share one browser-sized fixture. Running all
  // four projects in parallel exhausts the Windows/CI renderer budget and
  // creates false setup timeouts; keep the default deterministic and allow an
  // explicit override for larger runners.
  fullyParallel: false,
  workers: Math.max(1, Number(process.env.PW_WORKERS ?? '1') || 1),
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 2 : 0,
  reporter: process.env.CI
    ? [['github'], ['html', { outputFolder: 'playwright-report', open: 'never' }]]
    : 'list',
  use: {
    baseURL: WEB_ORIGIN,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },
  webServer: [
    {
      command: 'npm run server',
      url: `${API_ORIGIN}/api/health`,
      timeout: 30_000,
      // Tests exercise the app directly, so the API must never require auth.
      // Starting our own server also prevents silently reusing a claim-mode
      // dev server (stop `npm run dev` before running the suite).
      // DOCUMENT_STORE=file keeps e2e independent of Postgres and `.env`.
      env: {
        AUTH_MODE: 'off',
        DOCUMENT_STORE: 'file',
        DATA_DIR: path.join(dataRoot, 'documents'),
        BLOB_DIR: path.join(dataRoot, 'blobs'),
        AUTH_STATE_FILE: path.join(dataRoot, 'auth.json'),
        AI_ENABLED: 'false',
        HOST: '127.0.0.1',
        PORT: API_PORT,
      },
      reuseExistingServer: false,
    },
    {
      command: `npm run dev:web -- --host 127.0.0.1 --port ${WEB_PORT} --strictPort`,
      url: WEB_ORIGIN,
      timeout: 30_000,
      reuseExistingServer: false,
    },
  ],
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
    { name: 'mobile-chromium', use: { ...devices['Pixel 5'] } },
  ],
});

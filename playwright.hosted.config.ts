import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { defineConfig, devices } from '@playwright/test';

// Hosted multi-user E2E (plan Task 7): a stub-provider hosted API backed by
// the dedicated local test database, plus the standard dev client. Required
// in the release gate once introduced — see test:e2e:hosted.
const hostedDataRoot = mkdtempSync(path.join(os.tmpdir(), 'docxcraft-hosted-e2e-'));
process.once('exit', () => rmSync(hostedDataRoot, { recursive: true, force: true }));

const databaseUrl =
  process.env.TEST_DATABASE_URL ?? 'postgres://docxcraft:docxcraft@localhost:5434/docxcraft_test';

export default defineConfig({
  testDir: './e2e',
  testMatch: ['**/auth.hosted.spec.ts', '**/ai-workflow.spec.ts'],
  // The hosted suite pays one cold Vite transform per worker plus multi-boot
  // flows; 60s accommodates that without touching any existing suite budget.
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  reporter: process.env.CI
    ? [['github'], ['html', { outputFolder: 'playwright-hosted-report', open: 'never' }]]
    : 'list',
  use: {
    baseURL: 'http://127.0.0.1:5136',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },
  webServer: [
    {
      command: 'npx tsx e2e/fixtures/hosted-server.ts',
      url: 'http://127.0.0.1:4175/api/health',
      timeout: 45_000,
      env: {
        TEST_DATABASE_URL: databaseUrl,
        HOST: '127.0.0.1',
        PORT: '4175',
        AI_ENABLED: 'true',
        AI_MAX_REQUESTS_PER_HOUR: '3',
      },
      reuseExistingServer: false,
    },
    {
      command: 'npx vite --host 127.0.0.1 --port 5136',
      url: 'http://127.0.0.1:5136',
      // The hosted suite pays one cold Vite transform per worker plus multi-boot
  // flows; 60s accommodates that without touching any existing suite budget.
  timeout: 60_000,
      reuseExistingServer: false,
    },
  ],
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    { name: 'webkit', use: { ...devices['Desktop Safari'] } },
  ],
});

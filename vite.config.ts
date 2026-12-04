import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react()],
  build: { manifest: true },
  server: {
    port: 5136,
    proxy: {
      '/api': {
        target: `http://127.0.0.1:${process.env.DOCXCRAFT_E2E_API_PORT ?? '4175'}`,
        changeOrigin: true,
      },
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: './src/test/setup.ts',
    testTimeout: 15000,
    // The default pools fail to inject the test context in this workspace
    // because the directory name contains a space ("Docx Editor"); vmThreads
    // keeps the jsdom runner functional. The server/scripts suites do not hit
    // that context-injection failure and must run under plain forks instead:
    // their dependency chain pulls pure-ESM packages (glob 14,
    // content-disposition 3 via @fastify/static) whose require() the vm pool
    // on Node 22 cannot service, while the forks pool loads them natively.
    projects: [
      {
        extends: true,
        test: {
          name: 'web',
          include: ['src/**/*.{test,spec}.{ts,tsx}'],
          pool: 'vmThreads',
          css: false,
          // jsdom environment setup is the dominant cost and thrashes when
          // many workers build environments at once, so keep concurrency
          // modest.
          maxWorkers: 2,
        },
      },
      {
        extends: true,
        test: {
          name: 'node',
          include: ['{server,scripts}/**/*.{test,spec}.{ts,tsx}'],
          pool: 'forks',
          css: false,
          maxWorkers: 2,
        },
      },
    ],
    // css:false must live inside each project: Vitest 5's inline projects do
    // not reliably inherit the root test.css option, and without it the
    // vmThreads project fails to transform node_modules CSS (prosemirror-view).
    exclude: ['**/node_modules/**', '**/dist/**', '**/e2e/**', '.kilo/**'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html', 'lcov'],
      reportsDirectory: './coverage',
      // Include unimported executable files; helpers must not inflate the total.
      include: ['src/**/*.{ts,tsx}', 'server/**/*.ts', 'scripts/**/*.ts'],
      exclude: [
        '**/*.{test,spec}.{ts,tsx}',
        '**/*.d.ts',
        'src/test/**',
        'server/__tests__/**',
        'scripts/__tests__/**',
        'src/main.tsx',
        // Translation catalogs are data (message tables), not logic.
        'src/i18n/locales/**',
        'src/i18n/editor/**',
        // Prisma-generated client.
        'server/generated/**',
      ],
      // Keep the gate above the pre-feature baseline while leaving a small
      // buffer for generated/runtime branches that are intentionally excluded.
      thresholds: { lines: 83, functions: 81, statements: 82, branches: 70 },
      // Without this a failing suite suppresses the report entirely, so CI
      // shows no numbers to act on.
      reportOnFailure: true,
    },
  },
});

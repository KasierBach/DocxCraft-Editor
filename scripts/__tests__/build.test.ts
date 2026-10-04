import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';

it('builds production code even when the caller and local env request development', async () => {
  const root = await mkdtemp(join(tmpdir(), 'docxcraft-production-build-'));
  try {
    await writeFile(join(root, 'index.html'), '<script type="module" src="/main.js"></script>');
    await writeFile(join(root, 'main.js'), 'console.log(process.env.NODE_ENV);');
    await writeFile(join(root, '.env'), 'NODE_ENV=development');
    await writeFile(join(root, 'vite.config.mjs'), 'export default {build: {modulePreload: {polyfill: false}}};');
    await promisify(execFile)(process.execPath, [resolve('node_modules/tsx/dist/cli.mjs'), resolve('scripts/build.ts')], {
      cwd: root,
      env: { ...process.env, NODE_ENV: 'development' },
    });
    const files = await readdir(join(root, 'dist/assets'));
    const bundle = await readFile(join(root, 'dist/assets', files.find((file) => file.endsWith('.js'))!), 'utf8');
    const messages: string[] = [];
    runInNewContext(bundle, { console: { log: (message: string) => messages.push(message) } });
    expect(messages).toEqual(['production']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// @vitest-environment node
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BlobNotFoundError, DiskBlobStorage } from '../blobStorage.ts';
import { createDocumentStore } from '../documentStore.ts';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, writeFile: vi.fn(actual.writeFile), rename: vi.fn(actual.rename), stat: vi.fn(actual.stat), readFile: vi.fn(actual.readFile), rm: vi.fn(actual.rm) };
});

const originalFs = await vi.importActual<typeof fs>('node:fs/promises');
const key = 'documents/document/version.docx';
const oldBytes = Uint8Array.from([1, 2, 3, 4]);
const newBytes = Uint8Array.from([5, 6, 7, 8, 9]);

describe('DiskBlobStorage', () => {
  let root: string;
  let store: DiskBlobStorage;

  beforeEach(async () => {
    root = await fs.mkdtemp(join(tmpdir(), 'docx-blob-contract-'));
    store = new DiskBlobStorage({ rootDir: root });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.mocked(fs.writeFile).mockReset().mockImplementation(originalFs.writeFile);
    vi.mocked(fs.rename).mockReset().mockImplementation(originalFs.rename);
    vi.mocked(fs.stat).mockReset().mockImplementation(originalFs.stat);
    vi.mocked(fs.readFile).mockReset().mockImplementation(originalFs.readFile);
    vi.mocked(fs.rm).mockReset().mockImplementation(originalFs.rm);
    await fs.rm(root, { recursive: true, force: true });
  });

  it('reads complete bytes after replacing a blob', async () => {
    await store.put(key, oldBytes);
    await store.put(key, newBytes);
    expect(await store.get(key)).toEqual(Buffer.from(newBytes));
    expect(await fs.readdir(dirname(join(root, key)))).toEqual(['version.docx']);
  });

  it.each([false, true])('a partial write failure exposes no partial blob (existing=%s)', async (existing) => {
    if (existing) await store.put(key, oldBytes);
    const failure = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    vi.mocked(fs.writeFile).mockImplementationOnce(async (path, _contents, options) => {
      await originalFs.writeFile(path, newBytes.slice(0, 2), options);
      throw failure;
    });

    await expect(store.put(key, newBytes)).rejects.toBe(failure);
    if (existing) expect(await store.get(key)).toEqual(Buffer.from(oldBytes));
    else await expect(store.get(key)).rejects.toBeInstanceOf(BlobNotFoundError);
    expect(await fs.readdir(dirname(join(root, key)))).toEqual(existing ? ['version.docx'] : []);
  });

  it('a failed publish preserves the old bytes and removes the unfinished file', async () => {
    await store.put(key, oldBytes);
    const failure = Object.assign(new Error('rename denied'), { code: 'EACCES' });
    vi.mocked(fs.rename).mockRejectedValueOnce(failure);

    await expect(store.put(key, newBytes)).rejects.toBe(failure);
    expect(await store.get(key)).toEqual(Buffer.from(oldBytes));
    expect(await fs.readdir(dirname(join(root, key)))).toEqual(['version.docx']);
  });

  it('retains both errors when a failed write cannot clean up its temporary file', async () => {
    const writeFailure = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    const cleanupFailure = Object.assign(new Error('cleanup denied'), { code: 'EACCES' });
    vi.mocked(fs.writeFile).mockImplementationOnce(async (path) => {
      await originalFs.writeFile(path, newBytes.slice(0, 2));
      throw writeFailure;
    });
    vi.mocked(fs.rm).mockRejectedValueOnce(cleanupFailure);
    await expect(store.put(key, newBytes)).rejects.toMatchObject({ errors: [writeFailure, cleanupFailure] });
    await expect(store.get(key)).rejects.toBeInstanceOf(BlobNotFoundError);
  });

  it('concurrent puts publish only complete bytes and use independent temporary files', async () => {
    await store.put(key, oldBytes);
    let signalStarted!: () => void;
    let releaseWrite!: () => void;
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    const released = new Promise<void>((resolve) => { releaseWrite = resolve; });
    vi.mocked(fs.writeFile).mockImplementationOnce(async (path, contents, options) => {
      await originalFs.writeFile(path, newBytes.slice(0, 2), options);
      signalStarted();
      await released;
      await originalFs.writeFile(path, contents, options);
    });
    const first = store.put(key, newBytes);
    try {
      await started;
      expect(await store.get(key)).toEqual(Buffer.from(oldBytes));
      const secondBytes = Uint8Array.from([10, 11, 12]);
      await store.put(key, secondBytes);
      expect(await store.get(key)).toEqual(Buffer.from(secondBytes));
    } finally {
      releaseWrite();
      await first;
    }
    expect(await store.get(key)).toEqual(Buffer.from(newBytes));
    expect(await fs.readdir(dirname(join(root, key)))).toEqual(['version.docx']);
  });

  it('only reports ENOENT as missing and preserves other read/stat failures', async () => {
    expect(await store.exists(key)).toBe(false);
    await expect(store.get(key)).rejects.toBeInstanceOf(BlobNotFoundError);
    const failure = Object.assign(new Error('I/O failure'), { code: 'EIO' });
    vi.mocked(fs.readFile).mockRejectedValueOnce(failure);
    await expect(store.get(key)).rejects.toBe(failure);
    vi.mocked(fs.stat).mockRejectedValueOnce(failure);
    await expect(store.exists(key)).rejects.toBe(failure);
  });

  it('deletes only the requested document prefix and permits missing deletes', async () => {
    await store.put(key, oldBytes);
    await store.put('documents/other/version.docx', newBytes);
    await store.deletePrefix('documents/document');
    expect(await store.exists(key)).toBe(false);
    expect(await store.get('documents/other/version.docx')).toEqual(Buffer.from(newBytes));
    await expect(store.delete(key)).resolves.toBeUndefined();
  });

  it('the file-store counterpart preserves committed bytes when pruning fails', async () => {
    const fileStore = createDocumentStore({ rootDirectory: root, maxVersionsPerDocument: 1 });
    const saved = await fileStore.saveNewDocument({ name: 'Original', buffer: oldBytes });
    const [oldVersion] = await fileStore.listDocumentVersions(saved.id);
    const oldPath = join(root, saved.id, `${oldVersion.id}.docx`);
    const failure = Object.assign(new Error('old version deletion denied'), { code: 'EACCES' });
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.mocked(fs.rm).mockImplementation(async (path, options) => {
      if (path === oldPath) throw failure;
      await originalFs.rm(path, options);
    });
    await expect(fileStore.updateDocument(saved.id, { buffer: newBytes, expectedRevision: 1 })).resolves.toMatchObject({ id: saved.id, revision: 2, versionCount: 1 });
    expect(await fileStore.readDocument(saved.id)).toEqual(Buffer.from(newBytes));
    expect(await fileStore.listDocuments()).toMatchObject([{ id: saved.id, revision: 2, versionCount: 1 }]);
    expect(await fileStore.listDocumentVersions(saved.id)).toHaveLength(1);
    expect(await originalFs.readFile(oldPath)).toEqual(Buffer.from(oldBytes));
    expect(warning, JSON.stringify({ oldPath, rmCalls: vi.mocked(fs.rm).mock.calls })).toHaveBeenCalledWith('Could not remove an obsolete document version.', failure);
  });
});

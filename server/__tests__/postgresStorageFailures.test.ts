// @vitest-environment node
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PrismaPg } from '@prisma/adapter-pg';
import JSZip from 'jszip';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { DiskBlobStorage, documentPrefix, documentVersionKey } from '../blobStorage.ts';
import { AccountService } from '../accountService.ts';
import { buildDocumentApiApp } from '../app.ts';
import { AuditService } from '../audit.ts';
import { DocumentConflictError, DocumentNotFoundError } from '../documentStore.ts';
import { PrismaClient } from '../generated/prisma/client.ts';
import { PostgresDocumentStore } from '../postgresDocumentStore.ts';
import { QuotaExceededError } from '../quotas.ts';
import { SessionService } from '../session.ts';
import { WorkspaceService } from '../workspace.ts';
import { acquireDatabaseLock } from './support/databaseLock.ts';

const databaseUrl = process.env.TEST_DATABASE_URL;
const oldBytes = Uint8Array.from([1, 2, 3]);
const newBytes = Uint8Array.from([4, 5, 6, 7]);

function requireTestDatabase(connectionString: string, ci: boolean) {
  const url = new URL(connectionString);
  const ciService = ci && url.port === '5432';
  const database = ciService ? 'docxcraft' : 'docxcraft_test';
  if (!['localhost', '127.0.0.1', 'postgres'].includes(url.hostname) || url.pathname !== `/${database}` || url.port !== (ciService ? '5432' : '5434')) {
    throw new Error('Storage failure tests require the dedicated test database.');
  }
  return database;
}

describe('storage test database admission', () => {
  it('accepts the isolated CI service database without weakening the local DB boundary', () => {
    expect(requireTestDatabase('postgres://docxcraft:test@127.0.0.1:5432/docxcraft', true)).toBe('docxcraft');
  });

  it('accepts the dedicated local test database', () => {
    expect(requireTestDatabase('postgres://docxcraft:test@localhost:5434/docxcraft_test', false)).toBe('docxcraft_test');
  });

  it.each([
    ['postgres://docxcraft:test@localhost:5433/docxcraft', false],
    ['postgres://docxcraft:test@localhost:5432/docxcraft', false],
    ['postgres://docxcraft:test@localhost:5434/docxcraft', true],
    ['postgres://docxcraft:test@database.example:5434/docxcraft_test', false],
  ] as const)('rejects non-test database %s (CI=%s)', (url, ci) => {
    expect(() => requireTestDatabase(url, ci)).toThrow('dedicated test database');
  });
});

describe.skipIf(!databaseUrl)('Postgres storage failure boundaries', () => {
  let prisma: PrismaClient;
  let blobs: DiskBlobStorage;
  let root: string;
  let releaseLock: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    if (!databaseUrl) throw new Error('TEST_DATABASE_URL is required.');
    const expectedDatabase = requireTestDatabase(databaseUrl, Boolean(process.env.CI));
    releaseLock = await acquireDatabaseLock(databaseUrl);
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
    const identity = await prisma.$queryRaw<Array<{ database: string; role: string }>>`SELECT current_database() AS database, current_user AS role`;
    expect(identity[0]?.database).toBe(expectedDatabase);
    expect(identity[0]?.role).toBe('docxcraft');
    root = await mkdtemp(join(tmpdir(), 'docx-pg-failure-'));
    blobs = new DiskBlobStorage({ rootDir: root });
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    await prisma.$executeRawUnsafe('truncate "users", "oauth_accounts", "sessions", "documents", "document_versions", "audit_events", "blob_cleanup" cascade');
    await rm(root, { recursive: true, force: true });
    await mkdir(root, { recursive: true });
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await prisma?.$disconnect();
    if (root) await rm(root, { recursive: true, force: true });
    await releaseLock?.();
  });

  it('a post-commit pruning failure never deletes the committed latest bytes', async () => {
    const store = new PostgresDocumentStore({ prisma, blobs, maxVersionsPerDocument: 1 });
    const saved = await store.saveNewDocument({ name: 'Original', buffer: oldBytes });
    const [oldVersion] = await store.listDocumentVersions(saved.id);
    const oldKey = documentVersionKey(saved.id, oldVersion.id);
    const failure = Object.assign(new Error('old blob deletion denied'), { code: 'EACCES' });
    const deleteBlob = blobs.delete.bind(blobs);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(blobs, 'delete').mockImplementation(async (key) => {
      if (key === oldKey) throw failure;
      await deleteBlob(key);
    });

    await expect(store.updateDocument(saved.id, { name: 'Updated', buffer: newBytes, expectedRevision: 1 })).resolves.toMatchObject({ id: saved.id, name: 'Updated.docx', revision: 2, versionCount: 1 });
    expect(await store.readDocument(saved.id)).toEqual(Buffer.from(newBytes));
    expect(await store.listDocuments()).toMatchObject([{ id: saved.id, name: 'Updated.docx', revision: 2, versionCount: 1 }]);
    expect(await store.listDocumentVersions(saved.id)).toHaveLength(1);
    expect(await blobs.get(oldKey)).toEqual(Buffer.from(oldBytes));
    expect(warning).toHaveBeenCalledWith('Could not remove an obsolete document blob.', failure);
  });

  it('a missing owner is rejected before writing a blob', async () => {
    const store = new PostgresDocumentStore({ prisma, blobs }).forOwner('ffffffff-ffff-4fff-8fff-ffffffffffff');
    await expect(store.saveNewDocument({ name: 'Rejected', buffer: newBytes })).rejects.toBeInstanceOf(DocumentNotFoundError);
    expect(await prisma.document.count()).toBe(0);
    expect(await prisma.documentVersion.count()).toBe(0);
    expect(await readdir(root, { recursive: true })).not.toEqual(expect.arrayContaining([expect.stringMatching(/\.docx$/)]));
  });

  it('a failed blob write leaves the existing document, revision and version untouched', async () => {
    const store = new PostgresDocumentStore({ prisma, blobs });
    const saved = await store.saveNewDocument({ name: 'Original', buffer: oldBytes });
    const versions = await store.listDocumentVersions(saved.id);
    const failure = Object.assign(new Error('blob storage unavailable'), { code: 'EIO' });
    const put = blobs.put.bind(blobs);
    vi.spyOn(blobs, 'put').mockImplementationOnce(async (key, buffer) => {
      await put(key, buffer);
      throw failure;
    });
    await expect(store.updateDocument(saved.id, { name: 'Rejected', buffer: newBytes, expectedRevision: 1 })).rejects.toBe(failure);
    expect(await store.readDocument(saved.id)).toEqual(Buffer.from(oldBytes));
    expect(await store.listDocuments()).toEqual([saved]);
    expect(await store.listDocumentVersions(saved.id)).toEqual(versions);
    expect(await readdir(join(root, 'documents', saved.id))).toEqual([`${versions[0].id}.docx`]);
  });

  it('a stale revision rollback removes only the rejected new blob', async () => {
    const store = new PostgresDocumentStore({ prisma, blobs });
    const saved = await store.saveNewDocument({ name: 'Original', buffer: oldBytes });
    const [version] = await store.listDocumentVersions(saved.id);
    await expect(store.updateDocument(saved.id, { buffer: newBytes, expectedRevision: 0 })).rejects.toBeInstanceOf(DocumentConflictError);
    expect(await store.readDocument(saved.id)).toEqual(Buffer.from(oldBytes));
    expect(await store.listDocuments()).toEqual([saved]);
    expect(await readdir(join(root, 'documents', saved.id))).toEqual([`${version.id}.docx`]);
  });

  it('serializes concurrent writes at the owner limit and keeps Trash in Usage', async () => {
    const user = await prisma.user.create({ data: {} });
    const store = new PostgresDocumentStore({ prisma, blobs }).forOwner(user.id);
    const workspace = new WorkspaceService({ prisma });
    const quotas = { maxDocuments: 2, maxStorageBytes: 6 };
    const first = await store.saveNewDocument({ name: 'First', buffer: oldBytes, quotas });
    const writes = await Promise.allSettled([
      store.updateDocument(first.id, { buffer: oldBytes, quotas }),
      store.saveNewDocument({ name: 'Second', buffer: oldBytes, quotas }),
    ]);
    expect(writes.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    expect(writes.find(({ status }) => status === 'rejected')).toMatchObject({ reason: expect.any(QuotaExceededError) });
    const beforeTrash = await workspace.usage(user.id);
    expect(beforeTrash.bytes).toBe(6);
    expect(await prisma.documentVersion.count()).toBe(2);
    await store.deleteDocument(first.id);
    expect(await workspace.usage(user.id)).toEqual(beforeTrash);
    await store.restoreDocument(first.id);
    expect(await workspace.usage(user.id)).toEqual(beforeTrash);
    await store.deleteDocument(first.id);
    await store.purgeDocument(first.id);
    expect((await workspace.usage(user.id)).documents).toBe(beforeTrash.documents - 1);
    expect((await workspace.usage(user.id)).bytes).toBeLessThan(beforeTrash.bytes);
    expect(await blobs.exists(documentPrefix(first.id))).toBe(false);
  });

  it('charges a shared edit to the owner and accounts for the version actually pruned', async () => {
    const owner = await prisma.user.create({ data: {} });
    const editor = await prisma.user.create({ data: { email: 'editor-quota@example.test', emailVerified: true } });
    const rootStore = new PostgresDocumentStore({ prisma, blobs, maxVersionsPerDocument: 1 });
    const workspace = new WorkspaceService({ prisma });
    const document = await rootStore.forOwner(owner.id).saveNewDocument({ name: 'Shared', buffer: oldBytes });
    await workspace.upsertShare(owner.id, document.id, editor.email!, 'editor');
    const shared = rootStore.forEditor(editor.id, editor.email!);
    await expect(shared.updateDocument(document.id, { buffer: newBytes, quotas: { maxDocuments: 1, maxStorageBytes: 3 } }))
      .rejects.toBeInstanceOf(QuotaExceededError);
    expect(await shared.readDocument(document.id)).toEqual(Buffer.from(oldBytes));
    await expect(shared.updateDocument(document.id, { buffer: newBytes, quotas: { maxDocuments: 1, maxStorageBytes: 4 } }))
      .resolves.toMatchObject({ versionCount: 1 });
    expect(await workspace.usage(owner.id)).toEqual({ documents: 1, bytes: 4 });
    expect(await workspace.usage(editor.id)).toEqual({ documents: 0, bytes: 0 });
  });

  it('passes the quota to concurrent hosted saves and keeps the limit occupied in Trash', async () => {
    const store = new PostgresDocumentStore({ prisma, blobs });
    const baseUrl = 'http://localhost:5136';
    const sessions = new SessionService({ prisma });
    const { id: userId } = await new AccountService({ prisma }).createGuest();
    const { token } = await sessions.createForUser(userId);
    const app = buildDocumentApiApp({
      store, staticDir: '', quotas: { maxDocuments: 1, maxStorageBytes: 10_000 },
      accounts: { accounts: new AccountService({ prisma }), sessions, providers: [], baseUrl },
      workspace: new WorkspaceService({ prisma }),
    });
    const zip = new JSZip();
    zip.file('[Content_Types].xml', '<Types/>');
    zip.file('word/document.xml', '<w:p><w:t>Quota regression</w:t></w:p>');
    const bytes = await zip.generateAsync({ type: 'nodebuffer' });
    const headers = { cookie: `docxcraft_session=${token}`, origin: baseUrl };
    const save = () => app.inject({
      method: 'POST', url: '/api/documents', payload: bytes,
      headers: { ...headers, 'content-type': 'application/octet-stream', 'x-document-name': 'Quota.docx' },
    });
    try {
      await app.ready();
      const results = await Promise.all([save(), save()]);
      expect(results.map(({ statusCode }) => statusCode).sort()).toEqual([201, 413]);
      const document = results.find(({ statusCode }) => statusCode === 201)!.json<{ id: string }>();
      expect((await app.inject({ method: 'DELETE', url: `/api/documents/${document.id}`, headers })).statusCode).toBe(204);
      expect((await save()).statusCode).toBe(413);
      const usage = await app.inject({ method: 'GET', url: '/api/workspace/usage', headers });
      expect(usage.json()).toMatchObject({ documents: 1, bytes: bytes.byteLength });
      expect((await app.inject({ method: 'DELETE', url: `/api/documents/${document.id}/purge`, headers })).statusCode).toBe(204);
      expect((await save()).statusCode).toBe(201);
    } finally {
      await app.close();
    }
  });

  it('rechecks the Trash cutoff after a concurrent Restore commits', async () => {
    const store = new PostgresDocumentStore({ prisma, blobs });
    const document = await store.saveNewDocument({ name: 'Restore wins', buffer: oldBytes });
    await prisma.document.update({ where: { id: document.id }, data: { deletedAt: new Date(0) } });
    let markChanged!: () => void;
    const changed = new Promise<void>((resolve) => { markChanged = resolve; });
    let allowCommit!: () => void;
    const release = new Promise<void>((resolve) => { allowCommit = resolve; });
    const restoring = prisma.$transaction(async (tx) => {
      await tx.document.update({ where: { id: document.id }, data: { deletedAt: null } });
      markChanged();
      await release;
    });
    await Promise.race([changed, restoring]);
    const expiring = store.purgeExpiredDocuments(new Date());
    try {
      await expect.poll(async () => {
        const [probe] = await prisma.$queryRaw<Array<{ waiting: boolean }>>`
          SELECT EXISTS (
            SELECT 1 FROM pg_stat_activity WHERE pid <> pg_backend_pid()
            AND wait_event_type = 'Lock' AND query ILIKE '%DELETE%documents%'
          ) AS waiting
        `;
        return probe.waiting;
      }, { timeout: 2500 }).toBe(true);
    } finally {
      allowCommit();
      await restoring;
      await expiring;
    }
    expect(await expiring).toBe(0);
    expect(await store.readDocument(document.id)).toEqual(Buffer.from(oldBytes));
    expect(await prisma.blobCleanup.count()).toBe(0);
  });

  it('retries account-deletion blob cleanup from a new store after a filesystem failure', async () => {
    const accounts = new AccountService({ prisma });
    const user = await accounts.createGuest();
    const unrelated = await accounts.createGuest();
    const store = new PostgresDocumentStore({ prisma, blobs });
    const trashed = await store.forOwner(user.id).saveNewDocument({ name: 'Trashed', buffer: oldBytes });
    const active = await store.forOwner(user.id).saveNewDocument({ name: 'Active', buffer: newBytes });
    const keep = await store.forOwner(unrelated.id).saveNewDocument({ name: 'Keep', buffer: oldBytes });
    await store.forOwner(user.id).deleteDocument(trashed.id);
    await accounts.deleteAccount(user.id);
    expect(await prisma.document.count({ where: { ownerId: user.id } })).toBe(0);
    expect(await prisma.blobCleanup.count()).toBe(2);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(blobs, 'deletePrefix').mockRejectedValueOnce(new Error('Disk busy'));
    await store.cleanupPendingBlobs();
    const jobs = await prisma.blobCleanup.findMany();
    expect(jobs).toHaveLength(1);
    expect(jobs[0].attempts).toBe(1);
    expect(jobs[0].nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    expect(await blobs.exists(jobs[0].key)).toBe(true);
    await prisma.blobCleanup.updateMany({ data: { nextAttemptAt: new Date(0) } });
    await new PostgresDocumentStore({ prisma, blobs }).cleanupPendingBlobs();
    expect(await prisma.blobCleanup.count()).toBe(0);
    expect(await blobs.exists(documentPrefix(trashed.id))).toBe(false);
    expect(await blobs.exists(documentPrefix(active.id))).toBe(false);
    expect(await store.readDocument(keep.id)).toEqual(Buffer.from(oldBytes));
  });

  it('the hosted API acknowledges and audits committed saves despite pruning failure, then accepts the next revision', async () => {
    const store = new PostgresDocumentStore({ prisma, blobs, maxVersionsPerDocument: 1 });
    const baseUrl = 'http://localhost:5136';
    const app = buildDocumentApiApp({
      store, staticDir: '', rateLimitMaxRequests: false,
      accounts: {
        accounts: new AccountService({ prisma }),
        sessions: new SessionService({ prisma, ttlMs: 60_000 }),
        providers: [], baseUrl, audit: new AuditService({ prisma }),
      },
    });
    await app.ready();
    try {
      const session = await app.inject({ method: 'GET', url: '/api/auth/session' });
      const cookieHeader = session.headers['set-cookie'];
      const cookies = Array.isArray(cookieHeader) ? cookieHeader : [cookieHeader];
      const cookie = cookies.filter((value): value is string => typeof value === 'string').map((value) => value.split(';')[0]).join('; ');
      const zip = new JSZip();
      zip.file('[Content_Types].xml', '<Types/>');
      zip.file('word/document.xml', '<w:p><w:t>Original</w:t></w:p>');
      const original = await zip.generateAsync({ type: 'nodebuffer', compression: 'STORE' });
      const headers = { cookie, origin: baseUrl, 'content-type': 'application/octet-stream', 'x-document-name': 'Audit.docx' };
      const created = await app.inject({ method: 'POST', url: '/api/documents', headers, payload: original });
      expect(created.statusCode).toBe(201);
      const id = created.json<{ id: string }>().id;
      const [oldVersion] = await store.listDocumentVersions(id);
      const oldKey = documentVersionKey(id, oldVersion.id);
      const failure = Object.assign(new Error('obsolete blob deletion denied'), { code: 'EACCES' });
      const deleteBlob = blobs.delete.bind(blobs);
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      vi.spyOn(blobs, 'delete').mockImplementation(async (key) => {
        if (key === oldKey) throw failure;
        await deleteBlob(key);
      });
      zip.file('word/document.xml', '<w:p><w:t>Updated</w:t></w:p>');
      const updated = await zip.generateAsync({ type: 'nodebuffer', compression: 'STORE' });
      const saved = await app.inject({ method: 'PUT', url: `/api/documents/${id}`, headers: { ...headers, 'if-match': '1' }, payload: updated });
      expect(saved.statusCode).toBe(200);
      expect(saved.json()).toMatchObject({ id, revision: 2, versionCount: 1 });
      const content = await app.inject({ method: 'GET', url: `/api/documents/${id}/content?markOpened=false`, headers: { cookie } });
      expect(content.statusCode).toBe(200);
      expect(content.rawPayload).toEqual(updated);
      expect(await prisma.auditEvent.count({ where: { documentId: id, action: 'document.update' } })).toBe(1);
      const next = await app.inject({ method: 'PUT', url: `/api/documents/${id}`, headers: { ...headers, 'if-match': '2' }, payload: updated });
      expect(next.statusCode).toBe(200);
      expect(next.json()).toMatchObject({ id, revision: 3 });
      expect(await prisma.auditEvent.count({ where: { documentId: id, action: 'document.update' } })).toBe(2);
    } finally {
      await app.close();
    }
  });
});

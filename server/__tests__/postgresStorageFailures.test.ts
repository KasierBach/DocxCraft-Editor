// @vitest-environment node
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PrismaPg } from '@prisma/adapter-pg';
import JSZip from 'jszip';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { DiskBlobStorage, documentVersionKey } from '../blobStorage.ts';
import { AccountService } from '../accountService.ts';
import { buildDocumentApiApp } from '../app.ts';
import { AuditService } from '../audit.ts';
import { DocumentConflictError } from '../documentStore.ts';
import { PrismaClient } from '../generated/prisma/client.ts';
import { PostgresDocumentStore } from '../postgresDocumentStore.ts';
import { SessionService } from '../session.ts';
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
    await prisma.$executeRawUnsafe('truncate "users", "oauth_accounts", "sessions", "documents", "document_versions", "audit_events" cascade');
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

  it('a database rollback removes the newly written blob and creates no document or version', async () => {
    const store = new PostgresDocumentStore({ prisma, blobs }).forOwner('ffffffff-ffff-4fff-8fff-ffffffffffff');
    await expect(store.saveNewDocument({ name: 'Rejected', buffer: newBytes })).rejects.toMatchObject({ code: 'P2003' });
    expect(await prisma.document.count()).toBe(0);
    expect(await prisma.documentVersion.count()).toBe(0);
    expect(await readdir(root, { recursive: true })).not.toEqual(expect.arrayContaining([expect.stringMatching(/\.docx$/)]));
  });

  it('a failed blob write leaves the existing document, revision and version untouched', async () => {
    const store = new PostgresDocumentStore({ prisma, blobs });
    const saved = await store.saveNewDocument({ name: 'Original', buffer: oldBytes });
    const versions = await store.listDocumentVersions(saved.id);
    const failure = Object.assign(new Error('blob storage unavailable'), { code: 'EIO' });
    vi.spyOn(blobs, 'put').mockRejectedValueOnce(failure);
    await expect(store.updateDocument(saved.id, { name: 'Rejected', buffer: newBytes, expectedRevision: 1 })).rejects.toBe(failure);
    expect(await store.readDocument(saved.id)).toEqual(Buffer.from(oldBytes));
    expect(await store.listDocuments()).toEqual([saved]);
    expect(await store.listDocumentVersions(saved.id)).toEqual(versions);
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

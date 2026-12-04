// @vitest-environment node
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PrismaPg } from '@prisma/adapter-pg';
import type { FastifyInstance } from 'fastify';
import JSZip from 'jszip';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { AccountService } from '../accountService.ts';
import { buildDocumentApiApp } from '../app.ts';
import { AuditService } from '../audit.ts';
import type { OAuthProvider } from '../auth/providers.ts';
import { DiskBlobStorage } from '../blobStorage.ts';
import { createDocumentStore } from '../documentStore.ts';
import { PrismaClient } from '../generated/prisma/client.ts';
import { PostgresDocumentStore } from '../postgresDocumentStore.ts';
import { SessionService, SESSION_COOKIE_NAME } from '../session.ts';
import { WorkspaceService } from '../workspace.ts';
import { acquireDatabaseLock } from './support/databaseLock.ts';

const databaseUrl = process.env.TEST_DATABASE_URL;
const hasDatabase = Boolean(databaseUrl);
const BASE_URL = 'http://localhost:5136';

const TRUNCATE =
  'truncate "users", "oauth_accounts", "sessions", "documents", "document_versions", "audit_events", "document_shares", "document_comments", "notifications", "api_tokens" cascade';

const unusedProvider: OAuthProvider = {
  id: 'github',
  label: 'Stub',
  createAuthorization: async () => ({ url: 'https://stub.example', state: 's' }),
  completeAuthorization: async () => ({
    provider: 'github',
    providerAccountId: 'x',
    email: null,
    emailVerified: false,
    name: null,
    avatarUrl: null,
  }),
};

function readCookie(setCookie: string | string[] | undefined, name: string) {
  const headers = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const match = headers.find((header) => header.startsWith(`${name}=`));
  return match ? match.split(';')[0] : undefined;
}

/** A minimal valid DOCX archive; route admission validates uploaded bytes. */
async function makeDocx(text: string): Promise<Buffer> {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<Types/>');
  zip.file('word/document.xml', `<w:p><w:t>${text}</w:t></w:p>`);
  return zip.generateAsync({ type: 'nodebuffer' });
}

// Skipped unless TEST_DATABASE_URL is set; expects migrations applied.
describe.skipIf(!hasDatabase)('document ownership', () => {
  let prisma: PrismaClient;
  let store: PostgresDocumentStore;
  let app: FastifyInstance;
  let accounts: AccountService;
  let sessions: SessionService;
  let workspace: WorkspaceService;
  let releaseLock: () => Promise<void>;

  beforeAll(async () => {
    if (!databaseUrl) {
      throw new Error('TEST_DATABASE_URL is required for the ownership tests.');
    }
    releaseLock = await acquireDatabaseLock(databaseUrl);
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
    store = new PostgresDocumentStore({
      prisma,
      blobs: new DiskBlobStorage({ rootDir: await mkdtemp(join(tmpdir(), 'docx-ownership-')) }),
    });
    accounts = new AccountService({ prisma });
    sessions = new SessionService({ prisma, ttlMs: 60_000 });
    workspace = new WorkspaceService({ prisma });

    app = buildDocumentApiApp({
      store,
      staticDir: '',
      accounts: {
        accounts,
        sessions,
        providers: [unusedProvider],
        baseUrl: BASE_URL,
      },
      workspace,
    });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await prisma.$disconnect();
    await releaseLock();
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(TRUNCATE);
  });

  async function guestSession() {
    const response = await app.inject({ method: 'GET', url: '/api/auth/session' });
    return {
      cookie: readCookie(response.headers['set-cookie'], SESSION_COOKIE_NAME) as string,
      userId: (response.json() as { user: { id: string } }).user.id,
    };
  }

  it('requires a session for document access', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/documents' });
    expect(response.statusCode).toBe(401);
  });

  it('rejects malformed hosted writes without persisting metadata, versions or success audit events', async () => {
    const guest = await guestSession();
    const auditedApp = buildDocumentApiApp({
      store, staticDir: '', rateLimitMaxRequests: false,
      accounts: {
        accounts: new AccountService({ prisma }),
        sessions: new SessionService({ prisma, ttlMs: 60_000 }),
        providers: [unusedProvider], baseUrl: BASE_URL,
        audit: new AuditService({ prisma }),
      },
    });
    await auditedApp.ready();
    const zip = new JSZip();
    zip.file('[Content_Types].xml', '<Types/>');
    zip.file('word/document.xml', '<w:p><w:t>Original</w:t></w:p>');
    const good = await zip.generateAsync({ type: 'nodebuffer' });
    const bad = Buffer.from(good);
    bad.writeUInt16LE(8, 8);
    const headers = { cookie: guest.cookie, origin: BASE_URL, 'content-type': 'application/octet-stream', 'x-document-name': 'Hosted.docx' };
    const events = () => prisma.auditEvent.findMany({ where: { actorUserId: guest.userId } });
    try {
      expect((await auditedApp.inject({ method: 'POST', url: '/api/documents', headers, payload: bad })).statusCode).toBe(400);
      expect(await prisma.document.count()).toBe(0);
      expect(await prisma.documentVersion.count()).toBe(0);
      expect(await events()).toEqual([]);
      const created = await auditedApp.inject({ method: 'POST', url: '/api/documents', headers, payload: good });
      expect(created.statusCode).toBe(201);
      const id = created.json<{ id: string }>().id;
      const before = await prisma.document.findUniqueOrThrow({ where: { id } });
      const auditBefore = await events();
      expect(auditBefore.map((event) => event.action)).toEqual(['document.create']);
      expect((await auditedApp.inject({ method: 'PUT', url: `/api/documents/${id}`, headers, payload: bad })).statusCode).toBe(400);
      expect(await prisma.document.findUniqueOrThrow({ where: { id } })).toEqual(before);
      expect(await prisma.documentVersion.count()).toBe(1);
      expect(await events()).toEqual(auditBefore);
      const content = await auditedApp.inject({ method: 'GET', url: `/api/documents/${id}/content?markOpened=false`, headers: { cookie: guest.cookie } });
      expect(content.rawPayload).toEqual(good);
      // Positive control proves that the real audit service is wired, not absent.
      expect((await auditedApp.inject({ method: 'PUT', url: `/api/documents/${id}`, headers, payload: good })).statusCode).toBe(200);
      expect((await events()).map((event) => event.action).sort()).toEqual(['document.create', 'document.update']);
    } finally {
      await auditedApp.close();
    }
  });

  it('isolates each owner’s documents', async () => {
    const alice = await guestSession();
    const bob = await guestSession();

    const aliceDoc = await store
      .forOwner(alice.userId)
      .saveNewDocument({ name: 'Alice.docx', buffer: Uint8Array.from([1, 2, 3]) });
    await store
      .forOwner(bob.userId)
      .saveNewDocument({ name: 'Bob.docx', buffer: Uint8Array.from([4, 5, 6]) });

    const aliceList = await app.inject({
      method: 'GET',
      url: '/api/documents',
      headers: { cookie: alice.cookie },
    });
    expect((aliceList.json() as Array<{ name: string }>).map((document) => document.name)).toEqual([
      'Alice.docx',
    ]);

    const bobList = await app.inject({
      method: 'GET',
      url: '/api/documents',
      headers: { cookie: bob.cookie },
    });
    expect((bobList.json() as Array<{ name: string }>).map((document) => document.name)).toEqual([
      'Bob.docx',
    ]);

    // Cross-owner access is a 404, not a leak.
    const crossRead = await app.inject({
      method: 'GET',
      url: `/api/documents/${aliceDoc.id}/content`,
      headers: { cookie: bob.cookie },
    });
    expect(crossRead.statusCode).toBe(404);

    const crossDelete = await app.inject({
      method: 'DELETE',
      url: `/api/documents/${aliceDoc.id}`,
      headers: { cookie: bob.cookie },
    });
    expect(crossDelete.statusCode).toBe(404);
  });

  /**
   * Seeds a signed-in user with a real email directly through the account
   * service, so share matching (which compares normalized emails, and never
   * matches the null email of an anonymous guest) can be exercised without a
   * live OAuth provider.
   */
  async function seedUser(email: string): Promise<{ userId: string; cookie: string }> {
    const { userId } = await accounts.findOrCreateUserFromProfile({
      provider: 'github',
      providerAccountId: email,
      email,
      emailVerified: true,
      name: email.split('@')[0] ?? email,
      avatarUrl: null,
    });
    const { token } = await sessions.createForUser(userId, { userAgent: null, ip: '127.0.0.1' });
    return { userId, cookie: `${SESSION_COOKIE_NAME}=${token}` };
  }

  async function shareDocument(
    ownerCookie: string,
    documentId: string,
    email: string,
    role: 'viewer' | 'editor',
  ) {
    const response = await app.inject({
      method: 'POST',
      url: `/api/workspace/documents/${documentId}/shares`,
      headers: { cookie: ownerCookie, origin: BASE_URL, 'content-type': 'application/json' },
      payload: { email, role },
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json<{ id: string; email: string; role: string }>();
  }

  async function ownerDocument(userId: string, name: string, buffer: number[]) {
    return store.forOwner(userId).saveNewDocument({ name, buffer: Uint8Array.from(buffer) });
  }

  it('requires verified email for shared listings, content, writes, and comments', async () => {
    const owner = await seedUser('verified-owner@example.com');
    const recipient = await seedUser('share-recipient@example.com');
    const owned = await ownerDocument(recipient.userId, 'Own.docx', [5]);
    const shared = await ownerDocument(owner.userId, 'Invited.docx', [7]);
    await shareDocument(owner.cookie, shared.id, 'share-recipient@example.com', 'editor');
    const headers = { cookie: recipient.cookie };
    expect((await app.inject({ method: 'GET', url: `/api/documents/${shared.id}/content`, headers })).statusCode).toBe(200);

    await prisma.user.update({ where: { id: recipient.userId }, data: { emailVerified: false } });
    const listing = await app.inject({ method: 'GET', url: '/api/workspace/documents', headers });
    expect(listing.json<Array<{ id: string }>>().map(({ id }) => id)).toEqual([owned.id]);
    expect((await app.inject({ method: 'GET', url: `/api/documents/${shared.id}/content`, headers })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/api/workspace/documents/${shared.id}/comments`, headers })).statusCode).toBe(404);
    expect((await app.inject({
      method: 'PUT', url: `/api/documents/${shared.id}`,
      headers: { ...headers, origin: BASE_URL, 'content-type': 'application/octet-stream', 'if-match': String(shared.revision), 'x-document-name': 'Invited.docx' },
      payload: await makeDocx('Recipient revision'),
    })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/api/documents/${owned.id}/content`, headers })).statusCode).toBe(200);
  });

  it('share editors can update and duplicate but cannot delete, restore or purge', async () => {
    const owner = await seedUser('owner-share@example.com');
    const editor = await seedUser('editor-share@example.com');
    const document = await ownerDocument(owner.userId, 'Shared.docx', [1, 2, 3]);
    await shareDocument(owner.cookie, document.id, 'editor-share@example.com', 'editor');

    const read = await app.inject({
      method: 'GET',
      url: `/api/documents/${document.id}/content`,
      headers: { cookie: editor.cookie },
    });
    expect(read.statusCode).toBe(200);
    expect(read.rawPayload).toEqual(Buffer.from([1, 2, 3]));

    const update = await app.inject({
      method: 'PUT',
      url: `/api/documents/${document.id}`,
      headers: {
        cookie: editor.cookie,
        origin: BASE_URL,
        'content-type': 'application/octet-stream',
        'x-document-name': 'Shared.docx',
        'if-match': String(document.revision),
      },
      payload: await makeDocx('Editor revision'),
    });
    expect(update.statusCode).toBe(200);

    const rename = await app.inject({
      method: 'PATCH',
      url: `/api/documents/${document.id}`,
      headers: { cookie: editor.cookie, origin: BASE_URL, 'content-type': 'application/json' },
      payload: { name: 'Renamed by editor.docx' },
    });
    expect(rename.statusCode).toBe(200);

    const duplicate = await app.inject({
      method: 'POST',
      url: `/api/documents/${document.id}/duplicate`,
      headers: { cookie: editor.cookie, origin: BASE_URL },
    });
    expect(duplicate.statusCode).toBe(201);
    // The duplicate belongs to the caller's own space, not the owner's.
    const duplicateOwner = await prisma.document.findUniqueOrThrow({
      where: { id: duplicate.json<{ id: string }>().id },
    });
    expect(duplicateOwner.ownerId).toBe(editor.userId);

    const remove = await app.inject({
      method: 'DELETE',
      url: `/api/documents/${document.id}`,
      headers: { cookie: editor.cookie, origin: BASE_URL },
    });
    expect(remove.statusCode).toBe(404);
    const trashList = await app.inject({
      method: 'GET',
      url: '/api/documents/trash',
      headers: { cookie: editor.cookie },
    });
    expect(trashList.statusCode).toBe(200);
    expect(trashList.json()).toEqual([]);
    // The owner's document survived the denied delete untouched.
    const afterDenied = await prisma.document.findUniqueOrThrow({ where: { id: document.id } });
    expect(afterDenied.deletedAt).toBeNull();
    expect(afterDenied.revision).toBe(2);
    expect(afterDenied.name).toBe('Renamed by editor.docx');

    const restore = await app.inject({
      method: 'POST',
      url: `/api/documents/${document.id}/restore`,
      headers: { cookie: editor.cookie, origin: BASE_URL },
    });
    expect(restore.statusCode).toBe(404);
    const purge = await app.inject({
      method: 'DELETE',
      url: `/api/documents/${document.id}/purge`,
      headers: { cookie: editor.cookie, origin: BASE_URL },
    });
    expect(purge.statusCode).toBe(404);
    expect(await prisma.document.count({ where: { id: document.id } })).toBe(1);
  });

  it('share viewers can read and comment but cannot write, duplicate or resolve', async () => {
    const owner = await seedUser('viewer-owner@example.com');
    const viewer = await seedUser('viewer@example.com');
    const document = await ownerDocument(owner.userId, 'Readonly.docx', [4, 5, 6]);
    await shareDocument(owner.cookie, document.id, 'viewer@example.com', 'viewer');

    for (const read of ['content', 'versions'] as const) {
      const response = await app.inject({
        method: 'GET',
        url: `/api/documents/${document.id}/${read}`,
        headers: { cookie: viewer.cookie },
      });
      expect(response.statusCode).toBe(200);
    }

    const update = await app.inject({
      method: 'PUT',
      url: `/api/documents/${document.id}`,
      headers: {
        cookie: viewer.cookie,
        origin: BASE_URL,
        'content-type': 'application/octet-stream',
        'x-document-name': 'Readonly.docx',
        'if-match': String(document.revision),
      },
      payload: await makeDocx('Denied viewer attempt'),
    });
    expect(update.statusCode).toBe(404);
    const rename = await app.inject({
      method: 'PATCH',
      url: `/api/documents/${document.id}`,
      headers: { cookie: viewer.cookie, origin: BASE_URL, 'content-type': 'application/json' },
      payload: { name: 'Viewer rename.docx' },
    });
    expect(rename.statusCode).toBe(404);
    const duplicate = await app.inject({
      method: 'POST',
      url: `/api/documents/${document.id}/duplicate`,
      headers: { cookie: viewer.cookie, origin: BASE_URL },
    });
    expect(duplicate.statusCode).toBe(404);

    // Viewer comment policy is separate from write permission: commenting is
    // allowed, resolving an editor action is denied with 403, and the denied
    // resolve leaves the comment and the owner's notifications untouched.
    const comment = await app.inject({
      method: 'POST',
      url: `/api/workspace/documents/${document.id}/comments`,
      headers: { cookie: viewer.cookie, origin: BASE_URL, 'content-type': 'application/json' },
      payload: { body: 'Viewer note' },
    });
    expect(comment.statusCode).toBe(201);
    const commentId = comment.json<{ id: string }>().id;
    const notificationsBefore = await prisma.notification.count();
    const resolve = await app.inject({
      method: 'PATCH',
      url: `/api/workspace/comments/${commentId}`,
      headers: { cookie: viewer.cookie, origin: BASE_URL, 'content-type': 'application/json' },
      payload: { resolved: true },
    });
    expect(resolve.statusCode).toBe(403);
    const storedComment = await prisma.documentComment.findUniqueOrThrow({ where: { id: commentId } });
    expect(storedComment.resolvedAt).toBeNull();
    expect(await prisma.notification.count()).toBe(notificationsBefore);
    // The owner's bytes were never touched by any denied viewer write.
    const content = await app.inject({
      method: 'GET',
      url: `/api/documents/${document.id}/content`,
      headers: { cookie: owner.cookie },
    });
    expect(content.rawPayload).toEqual(Buffer.from([4, 5, 6]));
    expect(await prisma.document.findUniqueOrThrow({ where: { id: document.id } })).toMatchObject({
      revision: 1,
      name: 'Readonly.docx',
    });
  });

  it('stranger guessed version and compare identifiers are denied without leaving traces', async () => {
    const owner = await seedUser('compare-owner@example.com');
    const stranger = await seedUser('stranger@example.com');
    const firstRevision = await makeDocx('First revision');
    const document = await store
      .forOwner(owner.userId)
      .saveNewDocument({ name: 'Compare.docx', buffer: firstRevision });
    const secondRevision = await makeDocx('Second revision');
    const update = await app.inject({
      method: 'PUT',
      url: `/api/documents/${document.id}`,
      headers: {
        cookie: owner.cookie,
        origin: BASE_URL,
        'content-type': 'application/octet-stream',
        'x-document-name': 'Compare.docx',
        'if-match': String(document.revision),
      },
      payload: secondRevision,
    });
    expect(update.statusCode).toBe(200);
    const versions = await app.inject({
      method: 'GET',
      url: `/api/documents/${document.id}/versions`,
      headers: { cookie: owner.cookie },
    });
    const versionIds = (versions.json() as Array<{ id: string }>).map((version) => version.id);
    expect(versionIds.length).toBe(2);
    // Versions list newest first; compare takes explicit endpoints.
    const newestVersionId = versionIds[0]!;
    const oldestVersionId = versionIds[1]!;

    const auditBefore = await prisma.auditEvent.findMany({ where: { actorUserId: stranger.userId } });
    const denials = await Promise.all([
      app.inject({ method: 'GET', url: `/api/documents/${document.id}/versions/${versionIds[0]}/content`, headers: { cookie: stranger.cookie } }),
      app.inject({ method: 'GET', url: `/api/documents/${document.id}/compare?from=${oldestVersionId}&to=${newestVersionId}`, headers: { cookie: stranger.cookie } }),
      app.inject({ method: 'PUT', url: `/api/documents/${document.id}`, headers: { cookie: stranger.cookie, origin: BASE_URL, 'content-type': 'application/octet-stream', 'x-document-name': 'Compare.docx' }, payload: await makeDocx('Denied stranger attempt') }),
      app.inject({ method: 'PATCH', url: `/api/documents/${document.id}`, headers: { cookie: stranger.cookie, origin: BASE_URL, 'content-type': 'application/json' }, payload: { name: 'Stolen.docx' } }),
      app.inject({ method: 'POST', url: `/api/documents/${document.id}/duplicate`, headers: { cookie: stranger.cookie, origin: BASE_URL } }),
      app.inject({ method: 'DELETE', url: `/api/documents/${document.id}`, headers: { cookie: stranger.cookie, origin: BASE_URL } }),
    ]);
    for (const denial of denials) {
      expect(denial.statusCode).toBe(404);
    }
    // No existence leak and no side effects: no audit rows for the stranger,
    // no new documents or versions, and the owner's bytes are intact.
    expect(await prisma.auditEvent.findMany({ where: { actorUserId: stranger.userId } })).toEqual(auditBefore);
    expect(await prisma.documentVersion.count({ where: { documentId: document.id } })).toBe(2);
    expect(await prisma.document.count({ where: { ownerId: stranger.userId } })).toBe(0);
    const ownerContent = await app.inject({
      method: 'GET',
      url: `/api/documents/${document.id}/content`,
      headers: { cookie: owner.cookie },
    });
    expect(ownerContent.rawPayload).toEqual(secondRevision);

    // The owner can compare both versions through the same route: metadata
    // plus a line-set text diff, never raw bytes.
    const compare = await app.inject({
      method: 'GET',
      url: `/api/documents/${document.id}/compare?from=${oldestVersionId}&to=${newestVersionId}`,
      headers: { cookie: owner.cookie },
    });
    expect(compare.statusCode).toBe(200);
    const compared = compare.json<{
      from: { id: string };
      to: { id: string };
      added: string[];
      removed: string[];
    }>();
    expect(compared.from.id).toBe(oldestVersionId);
    expect(compared.to.id).toBe(newestVersionId);
    expect(compared.added).toEqual(['Second revision']);
    expect(compared.removed).toEqual(['First revision']);
  });

  it('share revoke takes effect for the next request of an already opened recipient', async () => {
    const owner = await seedUser('revoke-owner@example.com');
    const editor = await seedUser('revoked-editor@example.com');
    const document = await ownerDocument(owner.userId, 'Revoked.docx', [1, 1, 1]);
    const share = await shareDocument(owner.cookie, document.id, 'revoked-editor@example.com', 'editor');

    const before = await app.inject({
      method: 'GET',
      url: `/api/documents/${document.id}/content`,
      headers: { cookie: editor.cookie },
    });
    expect(before.statusCode).toBe(200);

    const revoke = await app.inject({
      method: 'DELETE',
      url: `/api/workspace/documents/${document.id}/shares/${share.id}`,
      headers: { cookie: owner.cookie, origin: BASE_URL },
    });
    expect(revoke.statusCode).toBe(204);

    // Enforcement is per request, so the very next editor read is denied even
    // though a previous request had just succeeded.
    const after = await app.inject({
      method: 'GET',
      url: `/api/documents/${document.id}/content`,
      headers: { cookie: editor.cookie },
    });
    expect(after.statusCode).toBe(404);
    const write = await app.inject({
      method: 'PUT',
      url: `/api/documents/${document.id}`,
      headers: {
        cookie: editor.cookie,
        origin: BASE_URL,
        'content-type': 'application/octet-stream',
        'x-document-name': 'Revoked.docx',
        'if-match': String(document.revision),
      },
      payload: await makeDocx('Denied attempt'),
    });
    expect(write.statusCode).toBe(404);
    // The owner's document and the editor's earlier access trail survive; the
    // share row is the only thing removed.
    expect(await prisma.documentShare.count({ where: { documentId: document.id } })).toBe(0);
    expect(await prisma.document.count({ where: { id: document.id } })).toBe(1);
    const ownerContent = await app.inject({
      method: 'GET',
      url: `/api/documents/${document.id}/content`,
      headers: { cookie: owner.cookie },
    });
    expect(ownerContent.statusCode).toBe(200);
  });

  it('anonymous guests never match shares recorded for other emails', async () => {
    const owner = await seedUser('guest-owner@example.com');
    const document = await ownerDocument(owner.userId, 'Guestproof.docx', [1]);
    await shareDocument(owner.cookie, document.id, 'guest-someday@example.com', 'editor');

    const guest = await guestSession();
    const read = await app.inject({
      method: 'GET',
      url: `/api/documents/${document.id}/content`,
      headers: { cookie: guest.cookie },
    });
    expect(read.statusCode).toBe(404);
    const update = await app.inject({
      method: 'PUT',
      url: `/api/documents/${document.id}`,
      headers: {
        cookie: guest.cookie,
        origin: BASE_URL,
        'content-type': 'application/octet-stream',
        'x-document-name': 'Guestproof.docx',
        'if-match': String(document.revision),
      },
      payload: await makeDocx('Denied attempt'),
    });
    expect(update.statusCode).toBe(404);
    expect(await prisma.document.findUniqueOrThrow({ where: { id: document.id } })).toMatchObject({
      revision: 1,
    });
  });

  it('refuses to serve hosted accounts through a store without share scoping', async () => {
    // The file store cannot scope reads by share role: with hosted accounts it
    // would fall back to forOwner and serve every user's documents to every
    // session. The app must refuse to boot on that combination instead.
    const fileStoreRoot = await mkdtemp(join(tmpdir(), 'docx-hosted-file-'));
    expect(() =>
      buildDocumentApiApp({
        store: createDocumentStore({ rootDirectory: fileStoreRoot }),
        staticDir: '',
        accounts: {
          accounts,
          sessions,
          providers: [unusedProvider],
          baseUrl: BASE_URL,
        },
      }),
    ).toThrow(/share-scoped document store/);
  });
});

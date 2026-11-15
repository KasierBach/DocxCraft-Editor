// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PrismaPg } from '@prisma/adapter-pg';
import type { FastifyInstance } from 'fastify';
import JSZip from 'jszip';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AccountService } from '../accountService.ts';
import { buildDocumentApiApp } from '../app.ts';
import type { OAuthProvider } from '../auth/providers.ts';
import { AuditService } from '../audit.ts';
import { DiskBlobStorage } from '../blobStorage.ts';
import { PrismaClient } from '../generated/prisma/client.ts';
import { PostgresDocumentStore } from '../postgresDocumentStore.ts';
import { SessionService } from '../session.ts';
import { WorkspaceService } from '../workspace.ts';
import { acquireDatabaseLock } from './support/databaseLock.ts';

const databaseUrl = process.env.TEST_DATABASE_URL;
const BASE_URL = 'http://localhost:5136';
const TRUNCATE =
  'truncate "users", "oauth_accounts", "sessions", "documents", "document_versions", "audit_events", "document_shares", "document_comments", "api_tokens", "notifications", "ai_preferences", "ai_usage" cascade';

const provider: OAuthProvider = {
  id: 'google',
  label: 'Google',
  async createAuthorization() {
    throw new Error('not used');
  },
  async completeAuthorization() {
    throw new Error('not used');
  },
};

function readCookie(value: string | string[] | undefined) {
  const first = Array.isArray(value) ? value[0] : value;
  return first?.split(';')[0];
}

/** A minimal valid DOCX archive; document-route admission validates uploaded bytes. */
async function makeDocx(text: string): Promise<Buffer> {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<Types/>');
  zip.file('word/document.xml', `<w:p><w:t>${text}</w:t></w:p>`);
  return zip.generateAsync({ type: 'nodebuffer' });
}

describe.skipIf(!databaseUrl)('workspace routes (integration)', () => {
  let prisma: PrismaClient;
  let app: FastifyInstance;
  let releaseLock: () => Promise<void>;

  beforeAll(async () => {
    if (!databaseUrl) throw new Error('TEST_DATABASE_URL is required for workspace routes.');
    releaseLock = await acquireDatabaseLock(databaseUrl);
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
    const accounts = new AccountService({ prisma });
    app = buildDocumentApiApp({
      // Hosted accounts require a share-scoped store (the app refuses to boot
      // otherwise), so route-created documents land in prisma like production.
      store: new PostgresDocumentStore({
        prisma,
        blobs: new DiskBlobStorage({ rootDir: await mkdtemp(join(tmpdir(), 'docx-workspace-routes-')) }),
      }),
      staticDir: '',
      accounts: {
        accounts,
        sessions: new SessionService({ prisma, ttlMs: 60_000 }),
        providers: [provider],
        baseUrl: BASE_URL,
        audit: new AuditService({ prisma }),
      },
      workspace: new WorkspaceService({ prisma }),
      ai: { enabled: true, apiKey: 'test-key', provider: 'test', baseUrl: 'https://ai.example/v1', model: 'test-model', maxRequestsPerHour: 10 },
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

  async function session() {
    const response = await app.inject({ method: 'GET', url: '/api/auth/session' });
    expect(response.statusCode).toBe(200);
    return {
      cookie: readCookie(response.headers['set-cookie'])!,
      userId: (response.json() as { user: { id: string } }).user.id,
    };
  }

  /** Whole-store row counts used to prove denials leave no state behind. */
  async function counts() {
    const [documents, documentShares, documentComments, notifications, apiTokens, auditEvents] = await Promise.all([
      prisma.document.count(),
      prisma.documentShare.count(),
      prisma.documentComment.count(),
      prisma.notification.count(),
      prisma.apiToken.count(),
      prisma.auditEvent.count(),
    ]);
    return { documents, documentShares, documentComments, notifications, apiTokens, auditEvents };
  }

  it('covers workspace CRUD, public token access, notifications, and streaming chat', async () => {
    const { cookie, userId } = await session();
    const now = new Date();
    const documentId = randomUUID();
    await prisma.document.create({
      data: { id: documentId, ownerId: userId, name: 'Shared.docx', sizeInBytes: 1, versionCount: 1, revision: 1, createdAt: now, updatedAt: now, searchText: 'shared text' },
    });

    expect((await app.inject({ method: 'GET', url: '/api/workspace/documents?q=shared', headers: { cookie } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/workspace/usage', headers: { cookie } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'PATCH', url: `/api/workspace/documents/${documentId}`, headers: { cookie }, payload: { folder: 'Work', tags: ['one'], isStarred: true } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/workspace/documents/bulk', headers: { cookie }, payload: { documentIds: [documentId], folder: 'Archive' } })).json()).toEqual({ updated: 1 });

    const share = await app.inject({ method: 'POST', url: `/api/workspace/documents/${documentId}/shares`, headers: { cookie }, payload: { email: 'reviewer@example.com', role: 'viewer' } });
    expect(share.statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: `/api/workspace/documents/${documentId}/shares`, headers: { cookie } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'DELETE', url: `/api/workspace/documents/${documentId}/shares/${share.json().id}`, headers: { cookie } })).statusCode).toBe(204);

    const comment = await app.inject({ method: 'POST', url: `/api/workspace/documents/${documentId}/comments`, headers: { cookie }, payload: { body: 'Looks good', paraId: 'p1' } });
    expect(comment.statusCode).toBe(201);
    expect((await app.inject({ method: 'GET', url: `/api/workspace/documents/${documentId}/comments`, headers: { cookie } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'PATCH', url: `/api/workspace/comments/${comment.json().id}`, headers: { cookie }, payload: { resolved: true } })).statusCode).toBe(200);

    const token = await app.inject({ method: 'POST', url: '/api/account/tokens', headers: { cookie }, payload: { name: 'integration' } });
    expect(token.statusCode).toBe(201);
    expect((await app.inject({ method: 'GET', url: '/api/public/documents', headers: { authorization: `Bearer ${token.json().token}` } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/account/tokens', headers: { cookie } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'DELETE', url: `/api/account/tokens/${token.json().id}`, headers: { cookie } })).statusCode).toBe(204);

    expect((await app.inject({ method: 'GET', url: '/api/workspace/notifications', headers: { cookie } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/workspace/notifications/read', headers: { cookie }, payload: {} })).statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: '/api/ai/settings', headers: { cookie } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'PATCH', url: '/api/ai/settings', headers: { cookie }, payload: { model: 'test-model', enabled: true } })).statusCode).toBe(200);
    const settings = await app.inject({ method: 'GET', url: '/api/ai/settings', headers: { cookie } });
    const settingsBody = settings.json() as { providers: Array<{ id: string; capabilities: string[] }> };
    expect(settingsBody.providers.map((entry) => entry.id)).toEqual(expect.arrayContaining(['anthropic', 'gemini', 'groq', 'ollama']));
    expect(settingsBody.providers.every((entry) => entry.capabilities.includes('streaming'))).toBe(true);
    expect(settingsBody.providers.some((entry) => entry.capabilities.includes('tools'))).toBe(false);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('data: {"choices":[{"delta":{"content":"hello"}}]}\n\ndata: [DONE]\n\n', { status: 200 }));
    try {
      const chat = await app.inject({ method: 'POST', url: '/api/ai/chat', headers: { cookie }, payload: { messages: [{ role: 'user', content: 'hello' }] } });
      expect(chat.statusCode).toBe(200);
      expect(chat.body).toContain('hello');
      expect(fetchSpy.mock.calls[0]?.[1]).toMatchObject({ signal: expect.any(AbortSignal) });
    } finally {
      fetchSpy.mockRestore();
    }

    await app.inject({ method: 'PATCH', url: '/api/ai/settings', headers: { cookie }, payload: { provider: 'anthropic', model: 'claude-3-5-haiku-latest' } });
    const anthropicFetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('data: {"type":"content_block_delta","delta":{"text":"anthropic"}}\n\ndata: {"type":"message_stop"}\n\n', { status: 200 }));
    try {
      const chat = await app.inject({ method: 'POST', url: '/api/ai/chat', headers: { cookie }, payload: { messages: [{ role: 'user', content: 'hello' }] } });
      expect(chat.statusCode).toBe(200);
      expect(chat.body).toContain('anthropic');
      expect(anthropicFetch.mock.calls[0]?.[1]).toMatchObject({ headers: expect.objectContaining({ 'x-api-key': 'test-key', 'anthropic-version': '2023-06-01' }) });
    } finally {
      anthropicFetch.mockRestore();
    }

    await app.inject({ method: 'PATCH', url: '/api/ai/settings', headers: { cookie }, payload: { provider: 'gemini', model: 'gemini-2.0-flash' } });
    const geminiFetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('data: {"candidates":[{"content":{"parts":[{"text":"gemini"}]}}]}\n\n', { status: 200 }));
    try {
      const chat = await app.inject({ method: 'POST', url: '/api/ai/chat', headers: { cookie }, payload: { messages: [{ role: 'user', content: 'hello' }] } });
      expect(chat.statusCode).toBe(200);
      expect(chat.body).toContain('gemini');
      expect(String(geminiFetch.mock.calls[0]?.[0])).toContain(':streamGenerateContent');
    } finally {
      geminiFetch.mockRestore();
    }
  });

  it('rejects unauthenticated and malformed workspace requests and keeps the AI endpoint operator-owned', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/workspace/documents' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/public/documents', headers: { authorization: 'Bearer invalid' } })).statusCode).toBe(401);

    const { cookie, userId } = await session();
    const documentId = randomUUID();
    const now = new Date();
    await prisma.document.create({
      data: { id: documentId, ownerId: userId, name: 'Validation.docx', sizeInBytes: 1, versionCount: 1, revision: 1, createdAt: now, updatedAt: now },
    });
    expect((await app.inject({ method: 'PATCH', url: `/api/workspace/documents/${documentId}`, headers: { cookie, origin: 'https://evil.example' }, payload: { folder: 'Blocked' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PATCH', url: `/api/workspace/documents/${documentId}`, headers: { cookie }, payload: { tags: 'not-an-array' } })).statusCode).toBe(400);

    const settings = await app.inject({ method: 'PATCH', url: '/api/ai/settings', headers: { cookie }, payload: { model: 'safe-model', baseUrl: 'https://attacker.example/v1' } });
    expect(settings.statusCode).toBe(200);
    expect(settings.json().baseUrl).toBe('https://ai.example/v1');

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('provider down', { status: 503 }));
    try {
      const chat = await app.inject({ method: 'POST', url: '/api/ai/chat', headers: { cookie }, payload: { messages: [{ role: 'user', content: 'hello' }] } });
      expect(chat.statusCode).toBe(502);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('denies stranger workspace attempts on a foreign document and leaves share, comment, notification and audit state untouched', async () => {
    const owner = await session();
    const stranger = await session();
    const now = new Date();
    const documentId = randomUUID();
    await prisma.document.create({
      data: { id: documentId, ownerId: owner.userId, name: 'Owner.docx', folder: 'Private', sizeInBytes: 1, versionCount: 1, revision: 1, createdAt: now, updatedAt: now },
    });
    const share = await app.inject({ method: 'POST', url: `/api/workspace/documents/${documentId}/shares`, headers: { cookie: owner.cookie }, payload: { email: 'reviewer@example.com', role: 'viewer' } });
    expect(share.statusCode).toBe(200);
    const shareId = (share.json() as { id: string }).id;
    const comment = await app.inject({ method: 'POST', url: `/api/workspace/documents/${documentId}/comments`, headers: { cookie: owner.cookie }, payload: { body: 'Owner note', paraId: 'p1' } });
    expect(comment.statusCode).toBe(201);
    const commentId = (comment.json() as { id: string }).id;
    const guessedCommentId = randomUUID();

    const strangerOwnDocumentId = randomUUID();
    await prisma.document.create({
      data: { id: strangerOwnDocumentId, ownerId: stranger.userId, name: 'Stranger.docx', sizeInBytes: 1, versionCount: 1, revision: 1, createdAt: now, updatedAt: now },
    });

    const before = await counts();
    const strangerAuditBefore = await prisma.auditEvent.findMany({ where: { actorUserId: stranger.userId } });

    const metadataPatch = await app.inject({ method: 'PATCH', url: `/api/workspace/documents/${documentId}`, headers: { cookie: stranger.cookie }, payload: { folder: 'Stolen' } });
    expect(metadataPatch.statusCode).toBe(404);
    const sharePost = await app.inject({ method: 'POST', url: `/api/workspace/documents/${documentId}/shares`, headers: { cookie: stranger.cookie }, payload: { email: 'attacker@example.com', role: 'editor' } });
    expect(sharePost.statusCode).toBe(404);
    const sharesGet = await app.inject({ method: 'GET', url: `/api/workspace/documents/${documentId}/shares`, headers: { cookie: stranger.cookie } });
    expect(sharesGet.statusCode).toBe(404);
    // The denial must not leak the owner's share list in the error body.
    expect(sharesGet.body).not.toContain('reviewer@example.com');
    const commentPost = await app.inject({ method: 'POST', url: `/api/workspace/documents/${documentId}/comments`, headers: { cookie: stranger.cookie }, payload: { body: 'Stranger note' } });
    expect(commentPost.statusCode).toBe(404);
    // A guessed (nonexistent) comment id 404s from the lookup before access checks.
    const resolveGuessed = await app.inject({ method: 'PATCH', url: `/api/workspace/comments/${guessedCommentId}`, headers: { cookie: stranger.cookie }, payload: { resolved: true } });
    expect(resolveGuessed.statusCode).toBe(404);
    // Even with the real comment id, a guest stranger cannot resolve: no email, no share match.
    const resolveKnown = await app.inject({ method: 'PATCH', url: `/api/workspace/comments/${commentId}`, headers: { cookie: stranger.cookie }, payload: { resolved: true } });
    expect(resolveKnown.statusCode).toBe(404);
    // Non-owner share deletion on a foreign document is a plain 404.
    const foreignShareDelete = await app.inject({ method: 'DELETE', url: `/api/workspace/documents/${documentId}/shares/${shareId}`, headers: { cookie: stranger.cookie } });
    expect(foreignShareDelete.statusCode).toBe(404);

    // Deletion is scoped by (shareId, documentId): a foreign but correctly
    // shaped share id pasted into the stranger's own document is a silent
    // no-op, and so is a plain wrong id on their own document.
    const ownDocumentForeignShareDelete = await app.inject({ method: 'DELETE', url: `/api/workspace/documents/${strangerOwnDocumentId}/shares/${shareId}`, headers: { cookie: stranger.cookie } });
    expect(ownDocumentForeignShareDelete.statusCode).toBe(204);
    const ownDocumentWrongShareDelete = await app.inject({ method: 'DELETE', url: `/api/workspace/documents/${strangerOwnDocumentId}/shares/${randomUUID()}`, headers: { cookie: stranger.cookie } });
    expect(ownDocumentWrongShareDelete.statusCode).toBe(204);

    expect(await counts()).toEqual(before);
    expect(await prisma.auditEvent.findMany({ where: { actorUserId: stranger.userId } })).toEqual(strangerAuditBefore);
    expect(await prisma.document.findUniqueOrThrow({ where: { id: documentId } })).toMatchObject({ folder: 'Private', isStarred: false });
    expect(await prisma.documentShare.count()).toBe(1);
    expect(await prisma.documentShare.findUniqueOrThrow({ where: { id: shareId } })).toMatchObject({ documentId, email: 'reviewer@example.com', role: 'viewer' });
    expect(await prisma.documentComment.count()).toBe(1);
    expect(await prisma.documentComment.findUniqueOrThrow({ where: { id: commentId } })).toMatchObject({ body: 'Owner note', resolvedAt: null });
    expect(await prisma.notification.count()).toBe(0);
  });

  it('denied stranger requests leave document, share, comment, notification and audit counts unchanged while a successful owner action still audits', async () => {
    const owner = await session();
    const stranger = await session();
    const now = new Date();
    const documentId = randomUUID();
    await prisma.document.create({
      data: { id: documentId, ownerId: owner.userId, name: 'Untouched.docx', sizeInBytes: 1, versionCount: 1, revision: 1, createdAt: now, updatedAt: now },
    });

    const before = await counts();
    const strangerAuditBefore = await prisma.auditEvent.findMany({ where: { actorUserId: stranger.userId } });
    expect(strangerAuditBefore).toEqual([]);

    const denials = await Promise.all([
      app.inject({ method: 'PATCH', url: `/api/workspace/documents/${documentId}`, headers: { cookie: stranger.cookie }, payload: { isStarred: true } }),
      app.inject({ method: 'POST', url: `/api/workspace/documents/${documentId}/shares`, headers: { cookie: stranger.cookie }, payload: { email: 'attacker@example.com', role: 'editor' } }),
      app.inject({ method: 'POST', url: `/api/workspace/documents/${documentId}/comments`, headers: { cookie: stranger.cookie }, payload: { body: 'Injected' } }),
      app.inject({ method: 'DELETE', url: `/api/workspace/documents/${documentId}/shares/${randomUUID()}`, headers: { cookie: stranger.cookie } }),
    ]);
    for (const denial of denials) {
      expect(denial.statusCode).toBe(404);
    }

    expect(await counts()).toEqual(before);
    expect(await prisma.auditEvent.findMany({ where: { actorUserId: stranger.userId } })).toEqual(strangerAuditBefore);

    // Positive control: the audit service is wired, so a successful owner write
    // does produce an audit row. Workspace mutations are not audited; the
    // document route is the audited owner action on this app.
    const created = await app.inject({ method: 'POST', url: '/api/documents', headers: { cookie: owner.cookie, origin: BASE_URL, 'content-type': 'application/octet-stream', 'x-document-name': 'Audited.docx' }, payload: await makeDocx('Audit control') });
    expect(created.statusCode).toBe(201);
    const ownerEvents = await prisma.auditEvent.findMany({ where: { actorUserId: owner.userId } });
    expect(ownerEvents.map((event) => event.action)).toEqual(['document.create']);
    expect(ownerEvents[0]?.documentId).toBe((created.json() as { id: string }).id);
    const after = await counts();
    // The PostgresDocumentStore persists the route-created document row, so
    // the successful control adds one document alongside its audit event.
    expect(after).toEqual({ ...before, documents: before.documents + 1, auditEvents: before.auditEvents + 1 });
  });

  it('requires editor access to resolve a comment: guest stranger denied, owner resolves and persists resolvedAt', async () => {
    const owner = await session();
    const created = await app.inject({ method: 'POST', url: '/api/documents', headers: { cookie: owner.cookie, origin: BASE_URL, 'content-type': 'application/octet-stream', 'x-document-name': 'Resolve.docx' }, payload: await makeDocx('Resolve me') });
    expect(created.statusCode).toBe(201);
    const createdBody = created.json() as { id: string; name: string; sizeInBytes: number };
    // The PostgresDocumentStore writes prisma.document rows for route-created
    // documents, so workspace access checks see this document directly.

    const comment = await app.inject({ method: 'POST', url: `/api/workspace/documents/${createdBody.id}/comments`, headers: { cookie: owner.cookie }, payload: { body: 'Needs work' } });
    expect(comment.statusCode).toBe(201);
    const commentId = (comment.json() as { id: string }).id;

    const stranger = await session();
    const strangerResolve = await app.inject({ method: 'PATCH', url: `/api/workspace/comments/${commentId}`, headers: { cookie: stranger.cookie }, payload: { resolved: true } });
    expect(strangerResolve.statusCode).toBe(404);
    expect((await prisma.documentComment.findUniqueOrThrow({ where: { id: commentId } })).resolvedAt).toBeNull();

    const ownerResolve = await app.inject({ method: 'PATCH', url: `/api/workspace/comments/${commentId}`, headers: { cookie: owner.cookie }, payload: { resolved: true } });
    expect(ownerResolve.statusCode).toBe(200);
    expect((ownerResolve.json() as { resolvedAt: string | null }).resolvedAt).not.toBeNull();
    expect((await prisma.documentComment.findUniqueOrThrow({ where: { id: commentId } })).resolvedAt).not.toBeNull();
  });

  it('rejects foreign origin and referer on state-changing workspace routes and lets a matching referer through', async () => {
    const owner = await session();
    const now = new Date();
    const documentId = randomUUID();
    await prisma.document.create({
      data: { id: documentId, ownerId: owner.userId, name: 'Guarded.docx', folder: 'Keep', sizeInBytes: 1, versionCount: 1, revision: 1, createdAt: now, updatedAt: now },
    });
    const before = await counts();

    // Even the document's own owner is rejected with a foreign Origin.
    const evilOriginPatch = await app.inject({ method: 'PATCH', url: `/api/workspace/documents/${documentId}`, headers: { cookie: owner.cookie, origin: 'https://evil.example' }, payload: { folder: 'Hijacked' } });
    expect(evilOriginPatch.statusCode).toBe(403);
    expect((evilOriginPatch.json() as { message: string }).message).toBe('Request origin is not allowed.');

    const attempts: Array<{ method: 'PATCH' | 'POST' | 'DELETE'; url: string; payload?: Record<string, unknown> }> = [
      { method: 'PATCH', url: `/api/workspace/documents/${documentId}`, payload: { folder: 'Hijacked' } },
      { method: 'POST', url: `/api/workspace/documents/${documentId}/shares`, payload: { email: 'attacker@example.com', role: 'editor' } },
      { method: 'POST', url: `/api/workspace/documents/${documentId}/comments`, payload: { body: 'Injected' } },
      { method: 'POST', url: '/api/account/tokens', payload: { name: 'Stolen token' } },
      { method: 'DELETE', url: `/api/account/tokens/${randomUUID()}` },
    ];
    const foreignHeaders: Array<{ origin?: string; referer?: string }> = [
      { origin: 'https://evil.example' },
      { referer: 'https://evil.example/documents' },
    ];
    for (const foreign of foreignHeaders) {
      for (const attempt of attempts) {
        const response = await app.inject({ method: attempt.method, url: attempt.url, headers: { cookie: owner.cookie, ...foreign }, payload: attempt.payload });
        expect(response.statusCode, `${attempt.method} ${attempt.url} with ${foreign.origin ?? foreign.referer}`).toBe(403);
        expect(await counts()).toEqual(before);
      }
    }

    // A matching Origin passes the gate and the mutation really runs.
    const matchingOrigin = await app.inject({ method: 'PATCH', url: `/api/workspace/documents/${documentId}`, headers: { cookie: owner.cookie, origin: BASE_URL }, payload: { folder: 'Moved' } });
    expect(matchingOrigin.statusCode).toBe(200);
    expect((matchingOrigin.json() as { folder: string | null }).folder).toBe('Moved');
    // A matching Referer passes too — the branch the denials above never reach.
    const matchingReferer = await app.inject({ method: 'PATCH', url: `/api/workspace/documents/${documentId}`, headers: { cookie: owner.cookie, referer: `${BASE_URL}/documents` }, payload: { folder: 'Moved again' } });
    expect(matchingReferer.statusCode).toBe(200);
    expect((matchingReferer.json() as { folder: string | null }).folder).toBe('Moved again');
  });

  it('returns API tokens once, keeps them out of listings, and makes foreign revocation a silent no-op', async () => {
    const userA = await session();
    const userB = await session();
    const createdA = await app.inject({ method: 'POST', url: '/api/account/tokens', headers: { cookie: userA.cookie }, payload: { name: 'show once' } });
    expect(createdA.statusCode).toBe(201);
    const tokenA = createdA.json() as { id: string; token: string };
    expect(tokenA.token).toMatch(/^dxc_/);
    const createdB = await app.inject({ method: 'POST', url: '/api/account/tokens', headers: { cookie: userB.cookie }, payload: { name: 'foreign token' } });
    expect(createdB.statusCode).toBe(201);
    const tokenB = createdB.json() as { id: string; token: string };

    const listA = await app.inject({ method: 'GET', url: '/api/account/tokens', headers: { cookie: userA.cookie } });
    expect(listA.statusCode).toBe(200);
    const listAIds = (listA.json() as Array<{ id: string }>).map((row) => row.id);
    expect(listAIds).toContain(tokenA.id);
    expect(listAIds).not.toContain(tokenB.id);
    expect(JSON.stringify(listA.json())).not.toContain(tokenA.token);
    expect(JSON.stringify(listA.json())).not.toContain(tokenB.token);

    const listB = await app.inject({ method: 'GET', url: '/api/account/tokens', headers: { cookie: userB.cookie } });
    expect(listB.statusCode).toBe(200);
    expect((listB.json() as Array<{ id: string }>).map((row) => row.id)).toEqual([tokenB.id]);
    expect(JSON.stringify(listB.json())).not.toContain(tokenA.token);

    // Revoking another user's token is a silent no-op: 204, row intact, token live.
    const foreignRevoke = await app.inject({ method: 'DELETE', url: `/api/account/tokens/${tokenB.id}`, headers: { cookie: userA.cookie } });
    expect(foreignRevoke.statusCode).toBe(204);
    expect((await prisma.apiToken.findUniqueOrThrow({ where: { id: tokenB.id } })).revokedAt).toBeNull();
    expect((await app.inject({ method: 'GET', url: '/api/public/documents', headers: { authorization: `Bearer ${tokenB.token}` } })).statusCode).toBe(200);

    // Revoking your own token takes effect immediately.
    const ownRevoke = await app.inject({ method: 'DELETE', url: `/api/account/tokens/${tokenA.id}`, headers: { cookie: userA.cookie } });
    expect(ownRevoke.statusCode).toBe(204);
    expect((await prisma.apiToken.findUniqueOrThrow({ where: { id: tokenA.id } })).revokedAt).not.toBeNull();
    expect((await app.inject({ method: 'GET', url: '/api/public/documents', headers: { authorization: `Bearer ${tokenA.token}` } })).statusCode).toBe(401);
  });
});

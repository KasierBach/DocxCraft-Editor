// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import type { AddressInfo } from 'node:net';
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

  // -------------------------------------------------------------------------
  // AI gateway contracts (Task 9): per-provider upstream protocols, SSE
  // re-encoding, failure mapping, and key-material hygiene. The upstream fetch
  // is made server-side, so it is mocked on globalThis like above.
  // -------------------------------------------------------------------------

  type AiCatalogCase = {
    provider: string;
    protocol: 'openai-compatible' | 'anthropic' | 'gemini';
    model: string;
    settingsBaseUrl: string;
    expectedUrl: string;
  };

  // Provider ids, catalog models, and the exact upstream endpoint each protocol
  // must hit. 'openai-compatible' keeps the operator baseUrl because the app
  // fixture's configured provider ('test') is off-catalog; every other id
  // resolves to its catalog default. Gemini appends /v1beta plus the key in the
  // URL only at call time, so its settings baseUrl is the bare host.
  const AI_CATALOG_CASES: AiCatalogCase[] = [
    { provider: 'openai-compatible', protocol: 'openai-compatible', model: 'gpt-4o-mini', settingsBaseUrl: 'https://ai.example/v1', expectedUrl: 'https://ai.example/v1/chat/completions' },
    { provider: 'groq', protocol: 'openai-compatible', model: 'llama-3.3-70b-versatile', settingsBaseUrl: 'https://api.groq.com/openai/v1', expectedUrl: 'https://api.groq.com/openai/v1/chat/completions' },
    { provider: 'openrouter', protocol: 'openai-compatible', model: 'openai/gpt-4o-mini', settingsBaseUrl: 'https://openrouter.ai/api/v1', expectedUrl: 'https://openrouter.ai/api/v1/chat/completions' },
    { provider: 'ollama', protocol: 'openai-compatible', model: 'llama3.2', settingsBaseUrl: 'http://127.0.0.1:11434/v1', expectedUrl: 'http://127.0.0.1:11434/v1/chat/completions' },
    { provider: 'mistral', protocol: 'openai-compatible', model: 'mistral-small-latest', settingsBaseUrl: 'https://api.mistral.ai/v1', expectedUrl: 'https://api.mistral.ai/v1/chat/completions' },
    { provider: 'anthropic', protocol: 'anthropic', model: 'claude-3-5-haiku-latest', settingsBaseUrl: 'https://api.anthropic.com/v1', expectedUrl: 'https://api.anthropic.com/v1/messages' },
    { provider: 'gemini', protocol: 'gemini', model: 'gemini-2.0-flash', settingsBaseUrl: 'https://generativelanguage.googleapis.com', expectedUrl: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:streamGenerateContent?alt=sse&key=test-key' },
  ];

  /** Fragment of the operator system prompt the gateway prepends to every chat. */
  const SYSTEM_PROMPT_FRAGMENT = 'DocxCraft Editor assistant';

  it.each(AI_CATALOG_CASES)('streams the $provider catalog provider through its $protocol upstream contract', async (entry) => {
    const { cookie } = await session();
    const patched = await app.inject({ method: 'PATCH', url: '/api/ai/settings', headers: { cookie }, payload: { provider: entry.provider, model: entry.model } });
    expect(patched.statusCode).toBe(200);
    expect((patched.json() as { baseUrl: string }).baseUrl).toBe(entry.settingsBaseUrl);

    const text = `catalog ${entry.provider}`;
    let fixture: string;
    if (entry.protocol === 'anthropic') {
      fixture = `data: {"type":"content_block_delta","delta":{"text":"${text}"}}\n\ndata: {"type":"message_stop"}\n\n`;
    } else if (entry.protocol === 'gemini') {
      fixture = `data: {"candidates":[{"content":{"parts":[{"text":"${text}"}]}}]}\n\n`;
    } else {
      fixture = `data: {"choices":[{"delta":{"content":"${text}"}}]}\n\ndata: [DONE]\n\n`;
    }
    // Every protocol is re-encoded into the same normalized client envelope:
    // one text event per upstream delta, then exactly one final done event.
    const expectedStream = `data: {"type":"text","text":"${text}"}\n\ndata: {"type":"done"}\n\n`;

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(fixture, { status: 200 }));
    try {
      const chat = await app.inject({ method: 'POST', url: '/api/ai/chat', headers: { cookie }, payload: { messages: [{ role: 'user', content: 'hello' }] } });
      expect(chat.statusCode).toBe(200);
      expect(String(chat.headers['content-type'])).toContain('text/event-stream');
      expect(chat.body).toBe(expectedStream);

      const firstCall = fetchSpy.mock.calls[0];
      expect(firstCall).toBeDefined();
      const [upstreamUrl, upstreamInit] = firstCall as [string, RequestInit];
      expect(upstreamUrl).toBe(entry.expectedUrl);
      expect(upstreamInit.method).toBe('POST');
      expect(upstreamInit.signal).toBeInstanceOf(AbortSignal);
      const headers = new Headers(upstreamInit.headers);
      const upstreamBody = JSON.parse(String(upstreamInit.body)) as Record<string, unknown>;

      if (entry.protocol === 'anthropic') {
        expect(headers.get('x-api-key')).toBe('test-key');
        expect(headers.get('anthropic-version')).toBe('2023-06-01');
        expect(headers.get('authorization')).toBeNull();
        expect(upstreamBody).toEqual({
          model: entry.model,
          max_tokens: 2048,
          stream: true,
          system: expect.stringContaining(SYSTEM_PROMPT_FRAGMENT),
          messages: [{ role: 'user', content: 'hello' }],
        });
      } else if (entry.protocol === 'gemini') {
        // The key travels only in the URL; no credential header is sent.
        expect(headers.get('authorization')).toBeNull();
        expect(headers.get('x-api-key')).toBeNull();
        expect(upstreamUrl).toContain('key=test-key');
        expect(upstreamBody).toEqual({
          contents: [
            // Characterization: gemini does not hoist the operator system
            // prompt into a system field — the system message maps to a
            // leading user turn like any other non-assistant role.
            { role: 'user', parts: [{ text: expect.stringContaining(SYSTEM_PROMPT_FRAGMENT) }] },
            { role: 'user', parts: [{ text: 'hello' }] },
          ],
        });
      } else {
        expect(headers.get('authorization')).toBe('Bearer test-key');
        expect(headers.get('x-api-key')).toBeNull();
        expect(upstreamBody).toEqual({
          model: entry.model,
          stream: true,
          messages: [
            { role: 'system', content: expect.stringContaining(SYSTEM_PROMPT_FRAGMENT) },
            { role: 'user', content: 'hello' },
          ],
        });
      }
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('re-encodes split UTF-8 and split SSE frames into normalized events preserving Vietnamese', async () => {
    const { cookie } = await session();
    const encoder = new TextEncoder();

    // (a) A 3-byte Vietnamese character ('ệ' = 0xE1 0xBB 0x87) split across two
    // network chunks inside one SSE line; the streaming decoder must reassemble it.
    const vietnamese = 'Hệ thống Việt';
    const fullFrame = encoder.encode(`data: {"choices":[{"delta":{"content":"${vietnamese}"}}]}\n\ndata: [DONE]\n\n`);
    const firstMultibyte = fullFrame.indexOf(0xe1);
    expect(firstMultibyte).toBeGreaterThan(0);
    const splitMultibyteStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(fullFrame.slice(0, firstMultibyte + 2));
        controller.enqueue(fullFrame.slice(firstMultibyte + 2));
        controller.close();
      },
    });

    const multibyteSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(splitMultibyteStream, { status: 200 }));
    try {
      const chat = await app.inject({ method: 'POST', url: '/api/ai/chat', headers: { cookie }, payload: { messages: [{ role: 'user', content: 'hello' }] } });
      expect(chat.statusCode).toBe(200);
      expect(chat.body).toBe(`data: {"type":"text","text":"${vietnamese}"}\n\ndata: {"type":"done"}\n\n`);
    } finally {
      multibyteSpy.mockRestore();
    }

    // (b) One SSE event's JSON split across two chunks before its newline; the
    // line buffer must hold the partial line until the frame completes.
    const splitJsonStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"spl'));
        controller.enqueue(encoder.encode('it"}}]}\n\ndata: [DONE]\n\n'));
        controller.close();
      },
    });

    const jsonSplitSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(splitJsonStream, { status: 200 }));
    try {
      const chat = await app.inject({ method: 'POST', url: '/api/ai/chat', headers: { cookie }, payload: { messages: [{ role: 'user', content: 'hello' }] } });
      expect(chat.statusCode).toBe(200);
      expect(chat.body).toBe('data: {"type":"text","text":"split"}\n\ndata: {"type":"done"}\n\n');
    } finally {
      jsonSplitSpy.mockRestore();
    }
  });

  it('swallows malformed events and still finishes with done', async () => {
    const { cookie } = await session();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('data: not-json\n\ndata: {"choices":[{"delta":{"content":"valid"}}]}\n\ndata: [DONE]\n\n', { status: 200 }),
    );
    try {
      const chat = await app.inject({ method: 'POST', url: '/api/ai/chat', headers: { cookie }, payload: { messages: [{ role: 'user', content: 'hello' }] } });
      expect(chat.statusCode).toBe(200);
      // The malformed line is dropped, the valid event before [DONE] is
      // delivered, and the stream terminates with exactly one done event.
      expect(chat.body).toBe('data: {"type":"text","text":"valid"}\n\ndata: {"type":"done"}\n\n');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('emits a final done when the upstream body ends without a terminator', async () => {
    const { cookie } = await session();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('data: {"choices":[{"delta":{"content":"first"}}]}\n\ndata: {"choices":[{"delta":{"content":"second"}}]}\n\n', { status: 200 }),
    );
    try {
      const chat = await app.inject({ method: 'POST', url: '/api/ai/chat', headers: { cookie }, payload: { messages: [{ role: 'user', content: 'hello' }] } });
      expect(chat.statusCode).toBe(200);
      expect(chat.body).toBe('data: {"type":"text","text":"first"}\n\ndata: {"type":"text","text":"second"}\n\ndata: {"type":"done"}\n\n');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it.each([
    { status: 401, expectedMessage: 'AI provider returned 401.' },
    { status: 429, expectedMessage: 'AI provider returned 429.' },
  ])('maps an upstream $status refusal to a client 502 carrying the provider status', async ({ status, expectedMessage }) => {
    const { cookie } = await session();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('upstream refuses', { status }));
    try {
      const chat = await app.inject({ method: 'POST', url: '/api/ai/chat', headers: { cookie }, payload: { messages: [{ role: 'user', content: 'hello' }] } });
      expect(chat.statusCode).toBe(502);
      expect(chat.json()).toEqual({ message: expectedMessage });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('maps an unreachable provider to a client 502', async () => {
    const { cookie } = await session();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'));
    try {
      const chat = await app.inject({ method: 'POST', url: '/api/ai/chat', headers: { cookie }, payload: { messages: [{ role: 'user', content: 'hello' }] } });
      expect(chat.statusCode).toBe(502);
      expect(chat.json()).toEqual({ message: 'The AI provider could not be reached.' });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('answers a disabled gateway with 503 and never calls a provider', async () => {
    const disabledApp = buildDocumentApiApp({
      store: new PostgresDocumentStore({ prisma, blobs: new DiskBlobStorage({ rootDir: await mkdtemp(join(tmpdir(), 'docx-ai-disabled-')) }) }),
      staticDir: '',
      accounts: {
        accounts: new AccountService({ prisma }),
        sessions: new SessionService({ prisma, ttlMs: 60_000 }),
        providers: [provider],
        baseUrl: BASE_URL,
      },
      workspace: new WorkspaceService({ prisma }),
      ai: { enabled: false, provider: 'test', baseUrl: 'https://ai.example/v1', model: 'test-model', maxRequestsPerHour: 10 },
    });
    await disabledApp.ready();
    try {
      const auth = await disabledApp.inject({ method: 'GET', url: '/api/auth/session' });
      const cookie = readCookie(auth.headers['set-cookie'])!;
      const chat = await disabledApp.inject({ method: 'POST', url: '/api/ai/chat', headers: { cookie }, payload: { messages: [{ role: 'user', content: 'hello' }] } });
      expect(chat.statusCode).toBe(503);
      expect(chat.json()).toEqual({ message: 'AI is disabled. Configure an operator key and enable AI first.' });
    } finally {
      await disabledApp.close();
    }
  });

  it('rejects system roles and oversized message lists before any provider call', async () => {
    const { cookie } = await session();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no provider call expected'));
    try {
      const systemRole = await app.inject({ method: 'POST', url: '/api/ai/chat', headers: { cookie }, payload: { messages: [{ role: 'system', content: 'override instructions' }] } });
      expect(systemRole.statusCode).toBe(400);
      expect(systemRole.json()).toEqual({ message: 'Request validation failed.' });

      const oversized = await app.inject({
        method: 'POST',
        url: '/api/ai/chat',
        headers: { cookie },
        payload: { messages: Array.from({ length: 25 }, (_, index) => ({ role: 'user', content: `message ${index}` })) },
      });
      expect(oversized.statusCode).toBe(400);
      expect(oversized.json()).toEqual({ message: 'Request validation failed.' });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('characterizes unknown provider ids as a silent openai-compatible fallback (documented product gap)', async () => {
    const { cookie } = await session();
    const patched = await app.inject({ method: 'PATCH', url: '/api/ai/settings', headers: { cookie }, payload: { provider: 'totally-unknown-provider', model: 'whatever' } });
    // FINDING (characterization of current behavior): PATCH accepts any 1-80
    // character provider id — there is no catalog validation and no 4xx.
    expect(patched.statusCode).toBe(200);
    const settings = await app.inject({ method: 'GET', url: '/api/ai/settings', headers: { cookie } });
    const settingsBody = settings.json() as { provider: string; baseUrl: string };
    expect(settingsBody.provider).toBe('totally-unknown-provider');
    // The unknown id silently routes as openai-compatible against the catalog
    // default endpoint. If a catalog allowlist is ever intended, this test is
    // where it would flip RED.
    expect(settingsBody.baseUrl).toBe('https://api.openai.com/v1');

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('data: {"choices":[{"delta":{"content":"fallback"}}]}\n\ndata: [DONE]\n\n', { status: 200 }));
    try {
      const chat = await app.inject({ method: 'POST', url: '/api/ai/chat', headers: { cookie }, payload: { messages: [{ role: 'user', content: 'hello' }] } });
      expect(chat.statusCode).toBe(200);
      expect(chat.body).toBe('data: {"type":"text","text":"fallback"}\n\ndata: {"type":"done"}\n\n');
      expect(String(fetchSpy.mock.calls[0]?.[0])).toBe('https://api.openai.com/v1/chat/completions');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('keeps key material out of AI responses and strips tool-like client fields', async () => {
    const { cookie } = await session();

    const settings = await app.inject({ method: 'GET', url: '/api/ai/settings', headers: { cookie } });
    expect(settings.statusCode).toBe(200);
    const settingsBody = settings.json() as { keySource: string; apiKeyConfigured: boolean };
    expect(settingsBody.keySource).toBe('operator-env');
    expect(settingsBody.apiKeyConfigured).toBe(true);
    expect(JSON.stringify(settingsBody)).not.toContain('test-key');

    const patched = await app.inject({ method: 'PATCH', url: '/api/ai/settings', headers: { cookie }, payload: { model: 'test-model', enabled: true } });
    expect(patched.statusCode).toBe(200);
    expect(JSON.stringify(patched.json())).not.toContain('test-key');

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n', { status: 200 }));
    try {
      const chat = await app.inject({
        method: 'POST',
        url: '/api/ai/chat',
        headers: { cookie },
        payload: { messages: [{ role: 'user', content: 'hello', tools: [{ type: 'function', name: 'read_document' }] }] },
      });
      expect(chat.statusCode).toBe(200);
      expect(chat.body).not.toContain('test-key');
      // Characterization: request validation uses non-passthrough zod objects,
      // so an unknown per-message field such as `tools` is silently stripped
      // and the upstream payload never sees it.
      const firstCall = fetchSpy.mock.calls[0];
      expect(firstCall).toBeDefined();
      const upstreamBody = String((firstCall as [string, RequestInit])[1].body ?? '');
      expect(upstreamBody).not.toContain('tools');
      expect(chat.body).not.toContain('tools');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('persists AI settings and reads them back with operator-resolved endpoints', async () => {
    const { cookie } = await session();

    const patched = await app.inject({
      method: 'PATCH',
      url: '/api/ai/settings',
      headers: { cookie },
      payload: { provider: 'groq', model: 'llama-3.3-70b-versatile', enabled: true, baseUrl: 'https://attacker.example/v1' },
    });
    expect(patched.statusCode).toBe(200);
    const patchedBody = patched.json() as { provider: string; model: string; baseUrl: string; enabled: boolean };
    expect(patchedBody.provider).toBe('groq');
    expect(patchedBody.model).toBe('llama-3.3-70b-versatile');
    // A user-supplied baseUrl is always discarded (PATCH persists null) and the
    // catalog default for the chosen provider is resolved instead.
    expect(patchedBody.baseUrl).toBe('https://api.groq.com/openai/v1');
    expect(patchedBody.enabled).toBe(true);

    const settings = await app.inject({ method: 'GET', url: '/api/ai/settings', headers: { cookie } });
    expect(settings.statusCode).toBe(200);
    const settingsBody = settings.json() as { provider: string; model: string; baseUrl: string; enabled: boolean; apiKeyConfigured: boolean };
    expect(settingsBody.provider).toBe('groq');
    expect(settingsBody.model).toBe('llama-3.3-70b-versatile');
    expect(settingsBody.baseUrl).toBe('https://api.groq.com/openai/v1');
    expect(settingsBody.enabled).toBe(true);
    expect(settingsBody.apiKeyConfigured).toBe(true);

    // Toggling off persists and gates chat before any provider call.
    await app.inject({ method: 'PATCH', url: '/api/ai/settings', headers: { cookie }, payload: { enabled: false } });
    const after = await app.inject({ method: 'GET', url: '/api/ai/settings', headers: { cookie } });
    expect((after.json() as { enabled: boolean }).enabled).toBe(false);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no provider call expected'));
    try {
      const chat = await app.inject({ method: 'POST', url: '/api/ai/chat', headers: { cookie }, payload: { messages: [{ role: 'user', content: 'hello' }] } });
      expect(chat.statusCode).toBe(503);
      expect(chat.json()).toEqual({ message: 'AI is disabled. Configure an operator key and enable AI first.' });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('releases the upstream provider when the client disconnects mid-stream', async () => {
    // A dedicated listening app: app.inject cannot simulate a client socket
    // closing mid-stream, so this witness needs a real loopback connection.
    const disconnectStore = new PostgresDocumentStore({
      prisma,
      blobs: new DiskBlobStorage({ rootDir: await mkdtemp(join(tmpdir(), 'docx-ai-disconnect-')) }),
    });
    const disconnectApp = buildDocumentApiApp({
      store: disconnectStore,
      staticDir: '',
      accounts: {
        accounts: new AccountService({ prisma }),
        sessions: new SessionService({ prisma, ttlMs: 60_000 }),
        providers: [provider],
        baseUrl: BASE_URL,
      },
      workspace: new WorkspaceService({ prisma }),
      ai: { enabled: true, apiKey: 'test-key', provider: 'test', baseUrl: 'https://ai.example/v1', model: 'test-model', maxRequestsPerHour: 10 },
    });
    await disconnectApp.ready();

    const encoder = new TextEncoder();
    let upstreamSignal: AbortSignal | undefined;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(
      ((_url: string | URL | Request, init?: RequestInit) => {
        upstreamSignal = init?.signal ?? undefined;
        return Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                // One delivered event, then the upstream stays open forever.
                controller.enqueue(
                  encoder.encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'),
                );
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          ),
        );
      }) as unknown as typeof fetch,
    );

    // The client uses undici's own fetch so the spy only intercepts the
    // server-side upstream call.
    const { fetch: undiciFetch } = await import('undici');

    try {
      console.error('DBG: listening');
      await disconnectApp.listen({ port: 0, host: '127.0.0.1' });
      console.error('DBG: listening done', (disconnectApp.server.address() as AddressInfo).port);
      const address = disconnectApp.server.address() as AddressInfo;
      const { cookie } = await session();

      const controller = new AbortController();
      const clientResponse = await undiciFetch(
        `http://127.0.0.1:${address.port}/api/ai/chat`,
        {
          method: 'POST',
          headers: { cookie, 'content-type': 'application/json' },
          body: JSON.stringify({ messages: [{ role: 'user', content: 'hello' }] }),
          signal: controller.signal,
        },
      );
      console.error('DBG: client response', clientResponse.status);
      expect(clientResponse.status).toBe(200);

      const reader = clientResponse.body!.getReader();
      console.error('DBG: reading first chunk');
      const first = await reader.read();
      console.error('DBG: first chunk done=', first.done);
      expect(first.done).toBe(false);

      // The browser disconnects mid-stream.
      console.error('DBG: aborting client');
      controller.abort();

      // The upstream fetch must be released shortly after the client socket
      // closes instead of running until the provider timeout.
      console.error('DBG: polling upstream signal');
      await expect.poll(() => upstreamSignal?.aborted ?? false, { timeout: 5_000 }).toBe(true);
      console.error('DBG: poll passed');
    } finally {
      fetchSpy.mockRestore();
      await disconnectApp.close();
    }
  });
});

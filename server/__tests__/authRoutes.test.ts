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
import type { OAuthProvider } from '../auth/providers.ts';
import { DiskBlobStorage } from '../blobStorage.ts';

import { PrismaClient } from '../generated/prisma/client.ts';
import { PostgresDocumentStore } from '../postgresDocumentStore.ts';
import { SessionService, SESSION_COOKIE_NAME } from '../session.ts';
import { acquireDatabaseLock } from './support/databaseLock.ts';

const databaseUrl = process.env.TEST_DATABASE_URL;
const hasDatabase = Boolean(databaseUrl);
const BASE_URL = 'http://localhost:5136';

const TRUNCATE =
  'truncate "users", "oauth_accounts", "sessions", "documents", "document_versions", "audit_events" cascade';

// A stand-in identity provider so the OAuth flow is exercised without network.
const stubProvider: OAuthProvider = {
  id: 'github',
  label: 'Stub',
  async createAuthorization(redirectUri) {
    return {
      url: `https://stub.example/authorize?redirect_uri=${encodeURIComponent(redirectUri)}`,
      state: 'stub-state',
    };
  },
  async completeAuthorization({ query, state }) {
    if (query.state !== state) {
      throw new Error('state mismatch');
    }
    return {
      provider: 'github',
      providerAccountId: 'stub-1',
      email: 'stub@example.com',
      emailVerified: true,
      name: 'Stub User',
      avatarUrl: null,
    };
  },
};

function readCookie(setCookie: string | string[] | undefined, name: string) {
  const headers = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const match = headers.find((header) => header.startsWith(`${name}=`));
  return match ? match.split(';')[0] : undefined;
}

// Skipped unless TEST_DATABASE_URL is set; expects migrations applied.
describe.skipIf(!hasDatabase)('auth routes (guest → sign-in)', () => {
  let prisma: PrismaClient;
  let app: FastifyInstance;
  let accounts: AccountService;
  let sessions: SessionService;
  let releaseLock: () => Promise<void>;

  beforeAll(async () => {
    if (!databaseUrl) {
      throw new Error('TEST_DATABASE_URL is required for the auth route tests.');
    }
    releaseLock = await acquireDatabaseLock(databaseUrl);
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
    accounts = new AccountService({ prisma });
    sessions = new SessionService({ prisma, ttlMs: 60_000 });

    app = buildDocumentApiApp({
      // Hosted accounts require a share-scoped store; the OAuth/session flows
      // here do not depend on document bytes, but the guard demands one.
      store: new PostgresDocumentStore({
        prisma,
        blobs: new DiskBlobStorage({ rootDir: await mkdtemp(join(tmpdir(), 'docx-auth-')) }),
      }),
      staticDir: '',
      accounts: {
        accounts,
        sessions,
        providers: [stubProvider],
        baseUrl: BASE_URL,
      },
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

  async function firstSession() {
    const response = await app.inject({ method: 'GET', url: '/api/auth/session' });
    return {
      cookie: readCookie(response.headers['set-cookie'], SESSION_COOKIE_NAME) as string,
      userId: (response.json() as { user: { id: string } }).user.id,
    };
  }

  /** Runs the stub OAuth flow for a fresh guest and returns the signed-in cookie. */
  async function signInViaStub() {
    const guest = await app.inject({ method: 'GET', url: '/api/auth/session' });
    const guestCookie = readCookie(guest.headers['set-cookie'], SESSION_COOKIE_NAME) as string;
    const start = await app.inject({
      method: 'GET',
      url: '/api/auth/github/start',
      headers: { cookie: guestCookie },
    });
    expect(start.statusCode).toBe(302);
    const stateCookie = readCookie(start.headers['set-cookie'], 'docx_oauth_state') as string;
    const callback = await app.inject({
      method: 'GET',
      url: '/api/auth/github/callback?code=abc&state=stub-state',
      headers: { cookie: `${guestCookie}; ${stateCookie}` },
    });
    expect(callback.statusCode).toBe(302);
    return readCookie(callback.headers['set-cookie'], SESSION_COOKIE_NAME) as string;
  }

  /** A minimal valid DOCX archive; route admission validates uploaded bytes. */
  async function makeDocx(text: string): Promise<Buffer> {
    const zip = new JSZip();
    zip.file('[Content_Types].xml', '<Types/>');
    zip.file('word/document.xml', `<w:p><w:t>${text}</w:t></w:p>`);
    return zip.generateAsync({ type: 'nodebuffer' });
  }

  /**
   * Seeds a signed-in user directly through the account and session services,
   * so multi-user isolation can be exercised even though the stub provider
   * always answers with the same profile.
   */
  async function seedUser(
    email: string,
  ): Promise<{ userId: string; token: string; cookie: string }> {
    const { userId } = await accounts.findOrCreateUserFromProfile({
      provider: 'github',
      providerAccountId: email,
      email,
      emailVerified: true,
      name: email.split('@')[0] ?? email,
      avatarUrl: null,
    });
    const { token } = await sessions.createForUser(userId, { userAgent: null, ip: '127.0.0.1' });
    return { userId, token, cookie: `${SESSION_COOKIE_NAME}=${token}` };
  }

  /** Full Set-Cookie line for `name`, not just the `name=value` pair. */
  function setCookieHeader(
    setCookie: string | string[] | undefined,
    name: string,
  ): string | undefined {
    const headers = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
    return headers.find((header) => header.startsWith(`${name}=`));
  }

  it('mints a guest session, then signs in and merges the guest', async () => {
    // 1. First visit: no cookie → anonymous guest + session cookie.
    const first = await app.inject({ method: 'GET', url: '/api/auth/session' });
    expect(first.statusCode).toBe(200);
    const firstBody = first.json();
    expect(firstBody.authenticated).toBe(false);
    expect(firstBody.user.isAnonymous).toBe(true);
    expect(typeof firstBody.user.createdAt).toBe('string');
    expect(firstBody.providers).toEqual([{ id: 'github', label: 'Stub' }]);

    const guestCookie = readCookie(first.headers['set-cookie'], SESSION_COOKIE_NAME);
    expect(guestCookie).toBeDefined();

    // 2. Start OAuth: redirect to the provider with a state cookie.
    const start = await app.inject({
      method: 'GET',
      url: '/api/auth/github/start',
      headers: { cookie: guestCookie },
    });
    expect(start.statusCode).toBe(302);
    expect(start.headers.location).toContain('stub.example');
    const stateCookie = readCookie(start.headers['set-cookie'], 'docx_oauth_state');
    expect(stateCookie).toBeDefined();

    // 3. Callback: exchanges the code, links the account, merges the guest.
    const callback = await app.inject({
      method: 'GET',
      url: '/api/auth/github/callback?code=abc&state=stub-state',
      headers: { cookie: `${guestCookie}; ${stateCookie}` },
    });
    expect(callback.statusCode).toBe(302);
    expect(callback.headers.location).toBe(BASE_URL);

    const signedInCookie = readCookie(callback.headers['set-cookie'], SESSION_COOKIE_NAME);
    expect(signedInCookie).toBeDefined();
    expect(signedInCookie).not.toBe(guestCookie);

    // 4. The new session is authenticated.
    const second = await app.inject({
      method: 'GET',
      url: '/api/auth/session',
      headers: { cookie: signedInCookie },
    });
    const secondBody = second.json();
    expect(secondBody.authenticated).toBe(true);
    expect(secondBody.user.isAnonymous).toBe(false);
    expect(secondBody.user.email).toBe('stub@example.com');
    expect(typeof secondBody.user.createdAt).toBe('string');

    // 5. The guest was merged away; one real account remains.
    expect(await prisma.user.count({ where: { isAnonymous: true } })).toBe(0);
    expect(await prisma.user.count()).toBe(1);
    expect(await prisma.oAuthAccount.count()).toBe(1);
  });

  it('rejects a callback whose state does not match', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/auth/github/callback?code=abc&state=wrong',
      headers: { cookie: 'docx_oauth_state=stub-state' },
    });

    expect(response.statusCode).toBe(400);
  });

  it('returns 404 for an unknown provider', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/auth/facebook/start' });
    expect(response.statusCode).toBe(404);
  });

  it('requires a session for account data', async () => {
    const exported = await app.inject({ method: 'GET', url: '/api/account/export' });
    expect(exported.statusCode).toBe(401);

    const deleted = await app.inject({ method: 'DELETE', url: '/api/account' });
    expect(deleted.statusCode).toBe(401);
  });

  it('exports the account as JSON', async () => {
    const session = await firstSession();

    const response = await app.inject({
      method: 'GET',
      url: '/api/account/export',
      headers: { cookie: session.cookie },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { user: { id: string }; documents: unknown[] };
    expect(body.user.id).toBe(session.userId);
    expect(Array.isArray(body.documents)).toBe(true);
  });

  it('deletes the account and its data', async () => {
    const session = await firstSession();

    const response = await app.inject({
      method: 'DELETE',
      url: '/api/account',
      headers: { cookie: session.cookie },
    });

    expect(response.statusCode).toBe(204);
    expect(await prisma.user.findUnique({ where: { id: session.userId } })).toBeNull();
  });

  it('logs out a hosted session and rejects its cookie afterwards', async () => {
    const signedInCookie = await signInViaStub();
    const who = await app.inject({
      method: 'GET',
      url: '/api/auth/session',
      headers: { cookie: signedInCookie },
    });
    expect(who.statusCode).toBe(200);
    expect((who.json() as { authenticated: boolean }).authenticated).toBe(true);
    const userId = (who.json() as { user: { id: string } }).user.id;

    // The cookie opens protected document routes before the logout.
    const before = await app.inject({
      method: 'GET',
      url: '/api/documents',
      headers: { cookie: signedInCookie },
    });
    expect(before.statusCode).toBe(200);

    const logout = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie: signedInCookie },
    });
    expect(logout.statusCode).toBe(204);

    // The session row is revoked, not merely forgotten by the browser.
    expect(await prisma.session.count({ where: { userId } })).toBe(0);

    // cookies.ts clearCookie emits exactly `${name}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`.
    expect(setCookieHeader(logout.headers['set-cookie'], SESSION_COOKIE_NAME)).toBe(
      `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
    );

    // The old cookie no longer authenticates: the session endpoint answers as a guest...
    const after = await app.inject({
      method: 'GET',
      url: '/api/auth/session',
      headers: { cookie: signedInCookie },
    });
    expect(after.statusCode).toBe(200);
    expect((after.json() as { authenticated: boolean }).authenticated).toBe(false);
    // ...and document routes reject it outright.
    const denied = await app.inject({
      method: 'GET',
      url: '/api/documents',
      headers: { cookie: signedInCookie },
    });
    expect(denied.statusCode).toBe(401);
  });

  it('rejects a callback without the state cookie', async () => {
    // No cookie header at all: the state the query carries was never issued to this browser.
    const response = await app.inject({
      method: 'GET',
      url: '/api/auth/github/callback?code=abc&state=stub-state',
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ message: 'The sign-in attempt expired. Try again.' });
    // Nothing was exchanged and nothing was created.
    expect(await prisma.user.count()).toBe(0);
    expect(await prisma.session.count()).toBe(0);
  });

  it('expires or revokes sessions immediately for protected document routes', async () => {
    const alice = await seedUser('alice-sessions@example.com');
    const bob = await seedUser('bob-sessions@example.com');

    const list = await app.inject({
      method: 'GET',
      url: '/api/account/sessions',
      headers: { cookie: alice.cookie },
    });
    expect(list.statusCode).toBe(200);
    const aliceSessionId = (list.json() as Array<{ id: string; isCurrent: boolean }>).find(
      (row) => row.isCurrent,
    )?.id;
    expect(aliceSessionId).toBeDefined();

    // Bob cannot revoke Alice's session: a foreign id is indistinguishable from
    // a missing one.
    const crossRevoke = await app.inject({
      method: 'DELETE',
      url: `/api/account/sessions/${aliceSessionId}`,
      headers: { cookie: bob.cookie },
    });
    expect(crossRevoke.statusCode).toBe(404);
    // Readback: Alice's session still resolves and still opens documents.
    expect(await sessions.resolve(alice.token)).not.toBeNull();
    expect(await prisma.session.count({ where: { userId: alice.userId } })).toBe(1);
    const aliceStillIn = await app.inject({
      method: 'GET',
      url: '/api/documents',
      headers: { cookie: alice.cookie },
    });
    expect(aliceStillIn.statusCode).toBe(200);

    // Alice revokes her own session and is signed out on the next request.
    const selfRevoke = await app.inject({
      method: 'DELETE',
      url: `/api/account/sessions/${aliceSessionId}`,
      headers: { cookie: alice.cookie },
    });
    expect(selfRevoke.statusCode).toBe(204);
    expect(await sessions.resolve(alice.token)).toBeNull();
    expect(await prisma.session.count({ where: { userId: alice.userId } })).toBe(0);
    const aliceDenied = await app.inject({
      method: 'GET',
      url: '/api/documents',
      headers: { cookie: alice.cookie },
    });
    expect(aliceDenied.statusCode).toBe(401);

    // Bob was untouched by Alice's revocation.
    const bobStillIn = await app.inject({
      method: 'GET',
      url: '/api/documents',
      headers: { cookie: bob.cookie },
    });
    expect(bobStillIn.statusCode).toBe(200);
    expect(await prisma.session.count({ where: { userId: bob.userId } })).toBe(1);
  });

  it('isolates account export and deletion across users', async () => {
    // Exports and cascade deletes read the `documents` table, so this test runs
    // against a Postgres-backed app: the file store used by this file's shared
    // app keeps metadata on disk and never writes document rows.
    const pgApp = buildDocumentApiApp({
      store: new PostgresDocumentStore({
        prisma,
        blobs: new DiskBlobStorage({ rootDir: await mkdtemp(join(tmpdir(), 'docx-auth-pg-')) }),
      }),
      staticDir: '',
      accounts: { accounts, sessions, providers: [stubProvider], baseUrl: BASE_URL },
    });
    await pgApp.ready();
    try {
      // Both accounts are seeded test fixtures; deleting one is safe.
      const alice = await seedUser('alice-export@example.com');
      const bob = await seedUser('bob-export@example.com');

      const createDocument = async (cookie: string, name: string, text: string) => {
        const created = await pgApp.inject({
          method: 'POST',
          url: '/api/documents',
          headers: {
            cookie,
            origin: BASE_URL,
            'content-type': 'application/octet-stream',
            'x-document-name': name,
          },
          payload: await makeDocx(text),
        });
        expect(created.statusCode, created.body).toBe(201);
        return created.json<{ id: string }>();
      };
      const aliceDoc = await createDocument(alice.cookie, 'Alice.docx', 'Alice content');
      const bobDoc = await createDocument(bob.cookie, 'Bob.docx', 'Bob content');

      const exportFor = async (cookie: string) => {
        const response = await pgApp.inject({
          method: 'GET',
          url: '/api/account/export',
          headers: { cookie },
        });
        expect(response.statusCode).toBe(200);
        return response.json() as {
          user: { id: string };
          documents: Array<{ id: string; name: string }>;
        };
      };

      const aliceExport = await exportFor(alice.cookie);
      expect(aliceExport.user.id).toBe(alice.userId);
      expect(aliceExport.documents.map((document) => document.id)).toEqual([aliceDoc.id]);
      expect(aliceExport.documents.map((document) => document.name)).toEqual(['Alice.docx']);
      expect(aliceExport.documents.map((document) => document.name)).not.toContain('Bob.docx');

      const bobExport = await exportFor(bob.cookie);
      expect(bobExport.user.id).toBe(bob.userId);
      expect(bobExport.documents.map((document) => document.id)).toEqual([bobDoc.id]);
      expect(bobExport.documents.map((document) => document.name)).toEqual(['Bob.docx']);
      expect(bobExport.documents.map((document) => document.name)).not.toContain('Alice.docx');

      // Deleting Alice removes her user, documents and sessions; Bob is intact.
      const deleted = await pgApp.inject({
        method: 'DELETE',
        url: '/api/account',
        headers: { cookie: alice.cookie },
      });
      expect(deleted.statusCode).toBe(204);

      expect(await prisma.user.findUnique({ where: { id: alice.userId } })).toBeNull();
      expect(await prisma.user.findUnique({ where: { id: bob.userId } })).toBeDefined();
      expect(await prisma.document.count({ where: { ownerId: alice.userId } })).toBe(0);
      expect(await prisma.document.count({ where: { ownerId: bob.userId } })).toBe(1);
      expect(await prisma.session.count({ where: { userId: alice.userId } })).toBe(0);
      expect(await prisma.session.count({ where: { userId: bob.userId } })).toBe(1);

      // Bob keeps working with his own documents after Alice's deletion.
      const bobList = await pgApp.inject({
        method: 'GET',
        url: '/api/documents',
        headers: { cookie: bob.cookie },
      });
      expect(bobList.statusCode).toBe(200);
      expect((bobList.json() as Array<{ id: string }>).map((document) => document.id)).toEqual([
        bobDoc.id,
      ]);
    } finally {
      await pgApp.close();
    }
  });
});

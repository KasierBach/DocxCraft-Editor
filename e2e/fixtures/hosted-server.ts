/**
 * Isolated hosted E2E server, assembled from the production components with a
 * stub OAuth provider (plan Task 7: provider boundary stub, no live OAuth).
 * The stub mints one account per callback `email` query parameter, so the
 * hosted spec can seed owner/editor/viewer/stranger identities without real
 * provider credentials.
 */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PrismaPg } from '@prisma/adapter-pg';

import { AccountService } from '../../server/accountService.ts';
import { buildDocumentApiApp } from '../../server/app.ts';
import { AuditService } from '../../server/audit.ts';
import type { OAuthProvider } from '../../server/auth/providers.ts';
import { DiskBlobStorage } from '../../server/blobStorage.ts';
import { PrismaClient } from '../../server/generated/prisma/client.ts';
import { PostgresDocumentStore } from '../../server/postgresDocumentStore.ts';
import { SessionService } from '../../server/session.ts';
import { WorkspaceService } from '../../server/workspace.ts';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl) {
  throw new Error('TEST_DATABASE_URL is required for the hosted E2E server.');
}
// Fail closed unless this is exactly the dedicated loopback test database.
const parsedDatabase = new URL(databaseUrl);
const databaseHost = parsedDatabase.hostname.replace(/^\[|\]$/g, '');
if (
  !['127.0.0.1', 'localhost'].includes(databaseHost) ||
  parsedDatabase.port !== '5434' ||
  parsedDatabase.pathname.replace(/\//g, '') !== 'docxcraft_test'
) {
  throw new Error(
    `Hosted E2E refuses a non-test database (${parsedDatabase.hostname}:${parsedDatabase.port}${parsedDatabase.pathname}).`,
  );
}

const stubProvider: OAuthProvider = {
  id: 'github',
  label: 'Stub',
  async createAuthorization() {
    return { url: '/stub-authorize', state: 'stub-state' };
  },
  async completeAuthorization({ query, state }) {
    if (query.state !== state) {
      throw new Error('state mismatch');
    }
    const email = String(query.email ?? '');
    if (!email.includes('@')) {
      throw new Error('missing stub email');
    }
    return {
      provider: 'stub',
      providerAccountId: email,
      email,
      emailVerified: true,
      name: email.split('@')[0] ?? email,
      avatarUrl: null,
    };
  },
};

async function main() {
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
  const blobRoot = await mkdtemp(join(tmpdir(), 'docxcraft-hosted-e2e-'));
  const store = new PostgresDocumentStore({
    prisma,
    blobs: new DiskBlobStorage({ rootDir: blobRoot }),
  });
  // The browser origin the client is served from; the hosted origin gate
  // compares state-changing requests against this value.
  const baseUrl = 'http://127.0.0.1:5136';
  const app = buildDocumentApiApp({
    store,
    staticDir: '',
    accounts: {
      accounts: new AccountService({ prisma }),
      sessions: new SessionService({ prisma, ttlMs: 60 * 60_000 }),
      providers: [stubProvider],
      baseUrl,
      audit: new AuditService({ prisma }),
    },
    workspace: new WorkspaceService({ prisma }),
    ai: {
      enabled: false,
      provider: 'openai-compatible',
      baseUrl: 'https://ai.invalid',
      model: 'stub-model',
      maxRequestsPerHour: 0,
    },
  });

  const port = Number(process.env.PORT ?? 4175);
  await app.listen({ port, host: '127.0.0.1' });
  const close = async () => {
    await app.close();
    await prisma.$disconnect();
    process.exit(0);
  };
  process.once('SIGINT', () => void close());
  process.once('SIGTERM', () => void close());
}

void main();

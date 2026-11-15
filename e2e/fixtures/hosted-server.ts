/**
 * Isolated hosted E2E server, assembled from the production components with a
 * stub OAuth provider (plan Task 7: provider boundary stub, no live OAuth).
 * The stub mints one account per callback `email` query parameter, so the
 * hosted spec can seed owner/editor/viewer/stranger identities without real
 * provider credentials.
 */
import { mkdtemp } from 'node:fs/promises';
import { createServer as createHttpServer, type Server } from 'node:http';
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


/**
 * Local SSE stub standing in for the AI provider (OpenAI-compatible wire
 * shape). Streams three events then [DONE]; a prompt containing "slow" makes
 * the first gap 2.5s so the Stop-button journey can cut mid-stream.
 */
function startAiStubServer(port: number): Promise<Server> {
  const server = createHttpServer((request, response) => {
    response.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
    });
    let body = '';
    request.on('data', (chunk: Buffer) => {
      body += String(chunk);
    });
    const chunks = ['Xin chào ', 'từ AI ', 'stub.'];
    let index = 0;
    const send = () => {
      if (response.destroyed) return;
      if (index < chunks.length) {
        response.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: chunks[index] } }] })}

`,
        );
        index += 1;
        setTimeout(send, body.includes('slow') && index === 1 ? 2500 : 50);
        return;
      }
      response.write('data: [DONE]' + String.fromCharCode(10, 10));
      response.end();
    };
    request.on('end', send);

  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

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
      // AI_ENABLED=true starts the local stub upstream and routes the gateway
      // at it; the default keeps AI off for the auth/hosted journeys.
      enabled: process.env.AI_ENABLED === 'true',
      apiKey: 'hosted-e2e-key',
      provider: 'openai-compatible',
      baseUrl: process.env.AI_ENABLED === 'true'
        ? 'http://127.0.0.1:4199/v1'
        : 'https://ai.invalid',
      model: 'stub-model',
      maxRequestsPerHour: Number(process.env.AI_MAX_REQUESTS_PER_HOUR ?? 10),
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

if (process.env.AI_ENABLED === 'true') {
  void startAiStubServer(4199);
}

void main();

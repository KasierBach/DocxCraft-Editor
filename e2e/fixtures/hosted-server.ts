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
import { WEB_ORIGIN } from './apiOrigin.ts';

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


type ControlledAiStream = {
  answer: string;
  started: boolean;
  prefixSent: boolean;
  released: boolean;
  finished: boolean;
  disconnected: boolean;
  release?: () => void;
  cancel?: () => void;
};

/** Local OpenAI-compatible provider; controls exist only on this loopback stub. */
function startAiStubServer(port: number): Promise<Server> {
  const controls = new Map<string, ControlledAiStream>();
  const status = (control: ControlledAiStream) => ({
    started: control.started,
    prefixSent: control.prefixSent,
    released: control.released,
    finished: control.finished,
    disconnected: control.disconnected,
  });
  const server = createHttpServer((request, response) => {
    const sendJson = (code: number, body: unknown) => {
      response.writeHead(code, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    const url = new URL(request.url ?? '/', `http://127.0.0.1:${port}`);
    const controlPath = /^\/_e2e\/streams\/(stub-model|e2e-[\w-]+)(\/release)?$/.exec(url.pathname);
    const model = controlPath?.[1];
    if (controlPath && model && request.method === 'GET') {
      const control = controls.get(model);
      if (!control) return sendJson(404, { message: 'Unknown stream.' });
      return sendJson(200, status(control));
    }
    if (controlPath && model && request.method === 'DELETE') {
      const control = controls.get(model);
      control?.cancel?.();
      controls.delete(model);
      return sendJson(204, undefined);
    }
    let body = '';
    let receivedBytes = 0;
    request.on('data', (chunk: Buffer) => {
      receivedBytes += chunk.byteLength;
      if (receivedBytes > 1024 * 1024) {
        if (!response.headersSent) sendJson(413, { message: 'Fixture request is too large.' });
        request.destroy();
        return;
      }
      body += String(chunk);
    });
    request.on('end', () => {
      let input: { model?: string; answer?: string };
      try {
        const parsed: unknown = JSON.parse(body || '{}');
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return sendJson(400, { message: 'Invalid fixture request.' });
        }
        input = parsed as typeof input;
      } catch {
        return sendJson(400, { message: 'Invalid fixture request.' });
      }
      if (controlPath && model && request.method === 'POST') {
        if (controlPath[2]) {
          const control = controls.get(model);
          if (!control) return sendJson(404, { message: 'Unknown stream.' });
          control.released = true;
          control.release?.();
          return sendJson(200, status(control));
        }
        if (controls.has(model)) return sendJson(409, { message: 'Stream already prepared.' });
        if (typeof input.answer !== 'string' || !input.answer || input.answer.length > 2000) {
          return sendJson(400, { message: 'A bounded synthetic answer is required.' });
        }
        const control: ControlledAiStream = {
          answer: input.answer,
          started: false,
          prefixSent: false,
          released: false,
          finished: false,
          disconnected: false,
        };
        controls.set(model, control);
        return sendJson(201, status(control));
      }
      if (request.method !== 'POST' || url.pathname !== '/v1/chat/completions') {
        return sendJson(404, { message: 'Unknown provider fixture route.' });
      }
      const control = input.model ? controls.get(input.model) : undefined;
      if (control?.started) return sendJson(409, { message: 'Stream already started.' });
      if (control) control.started = true;
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const chunks = control
        ? [control.answer.slice(0, 4), control.answer.slice(4)]
        : ['Xin chào ', 'từ AI ', 'stub.'];
      let index = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const send = () => {
        if (response.destroyed || response.writableEnded) return;
        if (index < chunks.length) {
          response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: chunks[index] } }] })}\n\n`);
          index += 1;
          if (control && index === 1) {
            control.prefixSent = true;
            if (!control.released) {
              control.release = send;
              return;
            }
          }
          timer = setTimeout(send, !control && body.includes('slow') && index === 1 ? 2500 : 50);
          return;
        }
        response.write('data: [DONE]\n\n');
        response.end();
      };
      if (control) control.cancel = () => response.destroy();
      response.once('finish', () => { if (control) control.finished = true; });
      response.once('close', () => {
        if (timer) clearTimeout(timer);
        if (control) {
          if (!response.writableFinished) control.disconnected = true;
          control.release = undefined;
          control.cancel = undefined;
        }
      });
      send();
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

async function main() {
  const aiStub = process.env.AI_ENABLED === 'true' ? await startAiStubServer(4199) : undefined;
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
  const blobRoot = await mkdtemp(join(tmpdir(), 'docxcraft-hosted-e2e-'));
  const store = new PostgresDocumentStore({
    prisma,
    blobs: new DiskBlobStorage({ rootDir: blobRoot }),
  });
  // The browser origin the client is served from; the hosted origin gate
  // compares state-changing requests against this value.
  const app = buildDocumentApiApp({
    store,
    staticDir: '',
    // All browser fixtures share loopback. Production rate limiting is covered separately.
    rateLimitMaxRequests: false,
    accounts: {
      accounts: new AccountService({ prisma }),
      sessions: new SessionService({ prisma, ttlMs: 60 * 60_000 }),
      providers: [stubProvider],
      baseUrl: WEB_ORIGIN,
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
    aiStub?.closeAllConnections();
    if (aiStub) await new Promise<void>((resolve, reject) => aiStub.close((error) => error ? reject(error) : resolve()));
    await app.close();
    await prisma.$disconnect();
    process.exit(0);
  };
  process.once('SIGINT', () => void close());
  process.once('SIGTERM', () => void close());
}

void main();

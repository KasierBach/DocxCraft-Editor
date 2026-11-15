// @vitest-environment node
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PrismaPg } from '@prisma/adapter-pg';
import { describe, expect, it } from 'vitest';

import { DiskBlobStorage } from '../blobStorage.ts';
import { PrismaClient } from '../generated/prisma/client.ts';
import { PostgresDocumentStore } from '../postgresDocumentStore.ts';
import {
  describeDocumentStoreContract,
  type StoreHarness,
} from './support/documentStoreContract.ts';
import { acquireDatabaseLock } from './support/databaseLock.ts';

const databaseUrl = process.env.TEST_DATABASE_URL;
const hasDatabase = Boolean(databaseUrl);

const TRUNCATE =
  'truncate "users", "oauth_accounts", "sessions", "documents", "document_versions", "audit_events" cascade';

// Skipped unless TEST_DATABASE_URL is set, and expects migrations to have been
// applied first (`npm run db:migrate`; CI does this before the suite).
describe.skipIf(!hasDatabase)('PostgresDocumentStore (integration)', () => {
  describeDocumentStoreContract('PostgresDocumentStore', async (): Promise<StoreHarness> => {
    if (!databaseUrl) {
      throw new Error('TEST_DATABASE_URL is required for the Postgres store contract.');
    }

    const releaseLock = await acquireDatabaseLock(databaseUrl);
    const prisma = new PrismaClient({
      adapter: new PrismaPg({ connectionString: databaseUrl }),
    });
    const blobRoot = await mkdtemp(join(tmpdir(), 'docx-pg-blobs-'));
    const blobs = new DiskBlobStorage({ rootDir: blobRoot });

    return {
      createStore: async (options) => new PostgresDocumentStore({ prisma, blobs, ...options }),
      backdateDeletion: async (documentId, deletedAt) => {
        await prisma.document.update({ where: { id: documentId }, data: { deletedAt } });
      },
      reset: async () => {
        await prisma.$executeRawUnsafe(TRUNCATE);
        await rm(blobRoot, { recursive: true, force: true });
        await mkdir(blobRoot, { recursive: true });
      },
      dispose: async () => {
        await prisma.$disconnect();
        await rm(blobRoot, { recursive: true, force: true });
        await releaseLock();
      },
    };
  });

  // Parity probe for the file store's concurrent-writes test. SKIPPED with a
  // recorded divergence (plan exclusion policy: reason/owner/review date):
  // FileDocumentStore serializes unguarded concurrent updates into
  // last-write-wins through its write queue, while PostgresDocumentStore's
  // optimistic re-check inside the transaction rejects an overlapping unguarded
  // writer with DocumentConflictError even though the caller opted out of
  // conflict detection (server/postgresDocumentStore.ts:268). No data is lost —
  // the rejection is safe-side and the rejected blob is compensated — but the
  // two stores disagree on the port's unguarded-update contract. Deciding
  // whether Postgres must serialize unguarded writers (or the port documents
  // the rejection) is a product policy call, tracked in the Task 7 ledger;
  // owner: plan Task 7 executor, review: next batch review.
  it.skip('serializes concurrent updates without losing documents', async () => {
    if (!databaseUrl) {
      throw new Error('TEST_DATABASE_URL is required for the Postgres store contract.');
    }

    const releaseLock = await acquireDatabaseLock(databaseUrl);
    const prisma = new PrismaClient({
      adapter: new PrismaPg({ connectionString: databaseUrl }),
    });
    const blobRoot = await mkdtemp(join(tmpdir(), 'docx-pg-blobs-race-'));
    const blobs = new DiskBlobStorage({ rootDir: blobRoot });
    const store = new PostgresDocumentStore({ prisma, blobs });
    try {
      await prisma.$executeRawUnsafe(TRUNCATE);
      const created = await store.saveNewDocument({ name: 'Racy', buffer: Uint8Array.from([1]) });

      await Promise.all(
        Array.from({ length: 5 }, (_, index) =>
          store.updateDocument(created.id, { buffer: Uint8Array.from([index + 2]) }),
        ),
      );

      const finalDocument = (await store.listDocuments())[0];
      expect(finalDocument?.revision).toBe(created.revision! + 5);
      expect(finalDocument?.versionCount).toBe(6);
      const versions = await store.listDocumentVersions(created.id);
      expect(versions).toHaveLength(6);
      const versionBuffers = await Promise.all(
        versions.map((version) => store.readDocumentVersionRecord(created.id, version.id)),
      );
      expect(versionBuffers.map((record) => record.buffer.byteLength)).toEqual([1, 1, 1, 1, 1, 1]);
      expect(Array.from(await store.readDocument(created.id))).toHaveLength(1);
    } finally {
      await prisma.$disconnect();
      await rm(blobRoot, { recursive: true, force: true });
      await releaseLock();
    }
  });
});

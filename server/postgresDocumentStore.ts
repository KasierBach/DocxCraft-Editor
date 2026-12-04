import { randomUUID } from 'node:crypto';

import type { Prisma, PrismaClient } from './generated/prisma/client.ts';
import {
  documentVersionKey,
  type BlobStoragePort,
} from './blobStorage.ts';
import { DocumentConflictError, DocumentNotFoundError } from './documentStore.ts';
import { createDuplicateName, ensureDocxName } from './documentNaming.ts';
import { extractDocxText } from './docxText.ts';
import { assertOwnerQuota, readOwnerUsage } from './quotas.ts';
import type {
  DocumentStorePort,
  ReadDocumentOptions,
  RenameDocumentInput,
  SaveDocumentInput,
  SavedDocumentSummary,
  SavedDocumentVersionRecord,
  SavedDocumentVersionSummary,
  UpdateDocumentInput,
} from './types.ts';

const DEFAULT_MAX_VERSIONS_PER_DOCUMENT = 100;

/** Either the root client or an interactive-transaction client. */
type Database = PrismaClient | Prisma.TransactionClient;

type DocumentRow = {
  id: string;
  name: string;
  sizeInBytes: bigint;
  lastOpenedAt: Date | null;
  versionCount: number;
  revision: number;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
};

type VersionRow = {
  id: string;
  documentId: string;
  name: string;
  sizeInBytes: bigint;
  createdAt: Date;
  storageKey: string;
};

function toDocumentSummary(row: DocumentRow): SavedDocumentSummary {
  return {
    id: row.id,
    name: row.name,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    sizeInBytes: Number(row.sizeInBytes),
    lastOpenedAt: row.lastOpenedAt ? row.lastOpenedAt.toISOString() : null,
    versionCount: row.versionCount,
    revision: row.revision,
    deletedAt: row.deletedAt ? row.deletedAt.toISOString() : null,
  };
}

function toVersionSummary(row: VersionRow): SavedDocumentVersionSummary {
  return {
    id: row.id,
    documentId: row.documentId,
    name: row.name,
    createdAt: row.createdAt.toISOString(),
    sizeInBytes: Number(row.sizeInBytes),
  };
}

/**
 * Prisma-backed document store: metadata in Postgres, .docx bytes in blob
 * storage. Mirrors `FileDocumentStore`'s behaviour so the two are
 * interchangeable behind `DocumentStorePort` (see the shared contract test).
 */
export class PostgresDocumentStore implements DocumentStorePort {
  private readonly prisma: PrismaClient;

  private readonly blobs: BlobStoragePort;

  private readonly maxVersionsPerDocument: number;

  private readonly ownerId: string | null;

  private readonly accessEmail: string | null;

  private readonly accessRole: 'editor' | null;

  get enforcesQuotaOnWrite(): true | undefined {
    return this.ownerId ? true : undefined;
  }

  constructor({
    prisma,
    blobs,
    maxVersionsPerDocument = DEFAULT_MAX_VERSIONS_PER_DOCUMENT,
    ownerId = null,
    accessEmail = null,
    accessRole = null,
  }: {
    prisma: PrismaClient;
    blobs: BlobStoragePort;
    maxVersionsPerDocument?: number;
    ownerId?: string | null;
    accessEmail?: string | null;
    accessRole?: 'editor' | null;
  }) {
    this.prisma = prisma;
    this.blobs = blobs;
    this.maxVersionsPerDocument = maxVersionsPerDocument;
    this.ownerId = ownerId;
    this.accessEmail = accessEmail?.trim().toLowerCase() ?? null;
    this.accessRole = accessRole;
  }

  forOwner(ownerId: string): DocumentStorePort {
    return new PostgresDocumentStore({
      prisma: this.prisma,
      blobs: this.blobs,
      maxVersionsPerDocument: this.maxVersionsPerDocument,
      ownerId,
    });
  }

  forAccess(userId: string, email: string): DocumentStorePort {
    return new PostgresDocumentStore({
      prisma: this.prisma,
      blobs: this.blobs,
      maxVersionsPerDocument: this.maxVersionsPerDocument,
      ownerId: userId,
      accessEmail: email,
    });
  }

  forEditor(userId: string, email: string): DocumentStorePort {
    return new PostgresDocumentStore({
      prisma: this.prisma,
      blobs: this.blobs,
      maxVersionsPerDocument: this.maxVersionsPerDocument,
      ownerId: userId,
      accessEmail: email,
      accessRole: 'editor',
    });
  }

  /** Owner filter applied to every query; `undefined` means "no scoping". */
  private get ownerFilter() {
    if (!this.ownerId) return {};
    if (!this.accessEmail) return { ownerId: this.ownerId };
    return {
      OR: [
        { ownerId: this.ownerId },
        { shares: { some: { email: this.accessEmail, ...(this.accessRole ? { role: this.accessRole } : {}) } } },
      ],
    };
  }

  async listDocuments() {
    const rows = await this.prisma.document.findMany({
      where: { deletedAt: null, ...this.ownerFilter },
      orderBy: { updatedAt: 'desc' },
    });
    return rows.map(toDocumentSummary);
  }

  async listDeletedDocuments() {
    const rows = await this.prisma.document.findMany({
      where: { deletedAt: { not: null }, ...this.ownerFilter },
      orderBy: { deletedAt: 'desc' },
    });
    return rows.map(toDocumentSummary);
  }

  async listDocumentVersions(documentId: string) {
    await this.requireDocument(this.prisma, documentId);
    const rows = await this.prisma.documentVersion.findMany({
      where: { documentId },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map(toVersionSummary);
  }

  async saveNewDocument({ name, buffer, quotas }: SaveDocumentInput) {
    const documentId = randomUUID();
    const versionId = randomUUID();
    const documentName = ensureDocxName(name);
    const storageKey = documentVersionKey(documentId, versionId);
    const timestamp = new Date();
    const searchText = await extractDocxText(buffer).catch(() => '');

    let staged = false;
    try {
      return await this.prisma.$transaction(async (tx) => {
        if (this.ownerId) {
          await this.lockQuotaOwner(tx, this.ownerId);
          if (quotas) assertOwnerQuota(await readOwnerUsage(tx, this.ownerId), quotas, BigInt(buffer.byteLength), true);
        }
        await tx.document.create({
          data: {
            id: documentId,
            ownerId: this.ownerId,
            name: documentName,
            sizeInBytes: BigInt(buffer.byteLength),
            versionCount: 1,
            revision: 1,
            searchText,
            createdAt: timestamp,
            updatedAt: timestamp,
          },
        });
        await tx.documentVersion.create({
          data: {
            id: versionId,
            documentId,
            storageKey,
            name: documentName,
            sizeInBytes: BigInt(buffer.byteLength),
            createdAt: timestamp,
          },
        });
        const created = await tx.document.update({
          where: { id: documentId },
          data: { latestVersionId: versionId },
        });
        staged = true;
        await this.blobs.put(storageKey, buffer);
        return toDocumentSummary(created);
      });
    } catch (error) {
      if (staged) await this.removeUncommittedBlob(versionId, storageKey);
      throw error;
    }
  }

  async updateDocument(id: string, { name, buffer, expectedRevision, quotas }: UpdateDocumentInput) {
    const versionId = randomUUID();
    const storageKey = documentVersionKey(id, versionId);
    const searchText = await extractDocxText(buffer).catch(() => '');

    let staged = false;
    let saved: { summary: SavedDocumentSummary; pruned: boolean };
    try {
      saved = await this.prisma.$transaction(async (tx) => {
        const target = await this.requireDocument(tx, id);
        if (target.ownerId) await this.lockQuotaOwner(tx, target.ownerId);
        const current = await this.requireDocument(tx, id);
        if (current.ownerId !== target.ownerId) throw new DocumentConflictError();
        if (expectedRevision !== undefined && current.revision !== expectedRevision) {
          throw new DocumentConflictError();
        }

        const usage = quotas && current.ownerId ? await readOwnerUsage(tx, current.ownerId) : null;
        const documentName = ensureDocxName(name ?? current.name);
        const timestamp = new Date();
        await tx.documentVersion.create({
          data: {
            id: versionId,
            documentId: id,
            storageKey,
            name: documentName,
            sizeInBytes: BigInt(buffer.byteLength),
            createdAt: timestamp,
          },
        });

        // Optimistic guard: only the writer holding `current.revision` wins.
        const updated = await tx.document.updateMany({
          where: { id, ownerId: current.ownerId, deletedAt: null, revision: current.revision, ...this.ownerFilter },
          data: {
            latestVersionId: versionId,
            name: documentName,
            sizeInBytes: BigInt(buffer.byteLength),
            versionCount: { increment: 1 },
            revision: { increment: 1 },
            searchText,
            updatedAt: timestamp,
          },
        });
        if (updated.count !== 1) {
          throw new DocumentConflictError();
        }

        const removed = await this.pruneVersions(tx, id, versionId);
        if (usage && quotas) {
          const removedBytes = removed.reduce((total, version) => total + version.sizeInBytes, 0n);
          assertOwnerQuota(usage, quotas, BigInt(buffer.byteLength) - removedBytes, false);
        }
        const row = await this.requireDocument(tx, id);
        staged = true;
        await this.blobs.put(storageKey, buffer);
        return { summary: toDocumentSummary(row), pruned: removed.length > 0 };
      });
    } catch (error) {
      if (staged) await this.removeUncommittedBlob(versionId, storageKey);
      throw error;
    }

    if (saved.pruned) await this.cleanupPendingBlobs();
    return saved.summary;
  }

  async renameDocument(id: string, { name, onPreviousName }: RenameDocumentInput) {
    const current = await this.requireDocument(this.prisma, id);
    const renamed = await this.prisma.document.update({
      where: { id },
      data: { name: ensureDocxName(name ?? current.name), updatedAt: new Date() },
    });
    onPreviousName?.(current.name);
    return toDocumentSummary(renamed);
  }

  async deleteDocument(id: string) {
    const deleted = await this.prisma.document.updateMany({
      where: { id, deletedAt: null, ...this.ownerFilter }, data: { deletedAt: new Date() },
    });
    if (!deleted.count) throw new DocumentNotFoundError(`Document ${id} was not found.`);
  }

  async restoreDocument(id: string) {
    const [restored] = await this.prisma.document.updateManyAndReturn({
      where: { id, deletedAt: { not: null }, ...this.ownerFilter },
      data: { deletedAt: null },
    });
    if (!restored) throw new DocumentNotFoundError(`Document ${id} was not found.`);
    return toDocumentSummary(restored);
  }

  async purgeDocument(id: string) {
    const deleted = await this.prisma.document.deleteMany({ where: { id, deletedAt: { not: null }, ...this.ownerFilter } });
    if (!deleted.count) throw new DocumentNotFoundError(`Document ${id} was not found.`);
    await this.cleanupPendingBlobs();
  }

  async purgeExpiredDocuments(deletedBefore: Date) {
    const deleted = await this.prisma.document.deleteMany({ where: { deletedAt: { lt: deletedBefore }, ...this.ownerFilter } });
    if (deleted.count) await this.cleanupPendingBlobs();
    return deleted.count;
  }

  async duplicateDocument(id: string) {
    const record = await this.readDocumentRecord(id);
    return this.saveNewDocument({
      name: createDuplicateName(record.metadata.name),
      buffer: record.buffer,
    });
  }

  async readDocument(id: string, options?: ReadDocumentOptions) {
    const record = await this.readDocumentRecord(id, options);
    return record.buffer;
  }

  async readDocumentRecord(id: string, options?: ReadDocumentOptions) {
    const document = await this.requireDocument(this.prisma, id);
    const version = await this.requireLatestVersion(document);
    const buffer = await this.blobs.get(version.storageKey);

    if (!options?.markOpened) {
      return { metadata: toDocumentSummary(document), buffer };
    }

    const touched = await this.prisma.document.update({
      where: { id },
      data: { lastOpenedAt: new Date() },
    });
    return { metadata: toDocumentSummary(touched), buffer };
  }

  async readDocumentVersionRecord(
    documentId: string,
    versionId: string,
  ): Promise<SavedDocumentVersionRecord> {
    await this.requireDocument(this.prisma, documentId);
    const version = await this.prisma.documentVersion.findFirst({
      where: { id: versionId, documentId },
    });
    if (!version) {
      throw new DocumentNotFoundError(
        `Version ${versionId} for document ${documentId} was not found.`,
      );
    }

    return {
      metadata: toVersionSummary(version),
      buffer: await this.blobs.get(version.storageKey),
    };
  }

  async checkReady() {
    await Promise.all([
      this.prisma.document.findFirst({
        where: this.ownerFilter,
        select: { id: true },
      }),
      this.blobs.checkReady?.(),
    ]);
  }

  async verifyIntegrity() {
    const documents = await this.prisma.document.findMany({
      where: { deletedAt: null, ...this.ownerFilter },
      select: { id: true, latestVersionId: true },
    });

    for (const document of documents) {
      const latest = document.latestVersionId
        ? await this.prisma.documentVersion.findFirst({
            where: { id: document.latestVersionId, documentId: document.id },
          })
        : null;
      if (!latest) {
        throw new Error(`Document ${document.id} has no valid latest version.`);
      }

      const versions = await this.prisma.documentVersion.findMany({
        where: { documentId: document.id },
        select: { storageKey: true },
      });
      for (const version of versions) {
        if (!(await this.blobs.exists(version.storageKey))) {
          throw new Error(`Document ${document.id} is missing a stored version.`);
        }
      }
    }
  }

  /** Keeps the new latest version even if its timestamp ties another version. */
  private async pruneVersions(tx: Prisma.TransactionClient, documentId: string, latestVersionId: string) {
    const versions = await tx.documentVersion.findMany({
      where: { documentId, id: { not: latestVersionId } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true, storageKey: true, sizeInBytes: true },
    });
    const removed = versions.slice(Math.max(this.maxVersionsPerDocument - 1, 0));

    if (removed.length > 0) {
      await tx.blobCleanup.createMany({ data: removed.map(({ storageKey: key }) => ({ key })), skipDuplicates: true });
      await tx.documentVersion.deleteMany({ where: { id: { in: removed.map((row) => row.id) } } });
    }
    await tx.document.update({
      where: { id: documentId },
      data: { versionCount: versions.length - removed.length + 1 },
    });

    return removed;
  }

  async cleanupPendingBlobs() {
    try {
      const pending = await this.prisma.$queryRaw<Array<{ key: string; prefix: boolean; attempts: number }>>`
        SELECT "key", prefix, attempts FROM blob_cleanup
        WHERE next_attempt_at <= CURRENT_TIMESTAMP ORDER BY next_attempt_at, "key" LIMIT 32
      `;
      for (const job of pending) {
        try {
          if (job.prefix) await this.blobs.deletePrefix(job.key);
          else await this.blobs.delete(job.key);
        } catch (error) {
          console.warn('Could not remove an obsolete document blob.', error);
          const delay = Math.min(30_000 * 2 ** job.attempts, 3_600_000);
          await this.prisma.$executeRaw`
            UPDATE blob_cleanup SET attempts = attempts + 1,
                next_attempt_at = CURRENT_TIMESTAMP + (${delay}::integer * INTERVAL '1 millisecond')
            WHERE "key" = ${job.key} AND attempts = ${job.attempts}
          `;
          continue;
        }
        await this.prisma.blobCleanup.deleteMany({ where: { key: job.key } });
      }
    } catch (error) {
      console.warn('Could not process pending document blob cleanup.', error);
    }
  }

  private async removeUncommittedBlob(versionId: string, key: string) {
    try {
      // An interrupted commit can succeed even if its caller saw an error.
      if (await this.prisma.documentVersion.findUnique({ where: { id: versionId }, select: { id: true } })) return;
      await this.prisma.blobCleanup.createMany({ data: [{ key }], skipDuplicates: true });
      await this.cleanupPendingBlobs();
    } catch (error) {
      console.warn('Could not queue cleanup after a failed document write.', error);
    }
  }

  private async lockQuotaOwner(tx: Prisma.TransactionClient, ownerId: string) {
    const owners = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM users WHERE id = ${ownerId}::uuid FOR NO KEY UPDATE`;
    if (owners.length === 0) throw new DocumentNotFoundError('The document owner no longer exists.');
  }

  private async requireDocument(db: Database, id: string) {
    const document = await db.document.findFirst({
      where: { id, deletedAt: null, ...this.ownerFilter },
    });
    if (!document) {
      throw new DocumentNotFoundError(`Document ${id} was not found.`);
    }
    return document;
  }

  private async requireLatestVersion(document: { id: string; latestVersionId: string | null }) {
    const version = document.latestVersionId
      ? await this.prisma.documentVersion.findFirst({
          where: { id: document.latestVersionId, documentId: document.id },
        })
      : null;
    if (!version) {
      throw new DocumentNotFoundError(`Document ${document.id} has no valid latest version.`);
    }
    return version;
  }
}

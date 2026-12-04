import type { DocumentStorePort } from './types.ts';
import type { Prisma } from './generated/prisma/client.ts';

export class QuotaExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QuotaExceededError';
  }
}

export type QuotaLimits = {
  maxDocuments: number;
  maxStorageBytes: number;
};

/** Counts each retained DOCX version once, including documents in Trash. */
export async function readOwnerUsage(db: Prisma.TransactionClient, ownerId: string) {
  const [usage] = await db.$queryRaw<Array<{ documents: bigint; bytes: bigint }>>`
    SELECT count(*) AS documents, COALESCE(sum(versions.bytes), 0)::bigint AS bytes
    FROM documents AS d
    LEFT JOIN LATERAL (
      SELECT sum(v.size_in_bytes) AS bytes FROM document_versions AS v WHERE v.document_id = d.id
    ) AS versions ON TRUE
    WHERE d.owner_id = ${ownerId}::uuid
  `;
  return { documents: Number(usage.documents), bytes: usage.bytes };
}

export function assertOwnerQuota(usage: { documents: number; bytes: bigint }, quotas: QuotaLimits, addedBytes: bigint, createsDocument: boolean) {
  if (createsDocument && usage.documents >= quotas.maxDocuments) {
    throw new QuotaExceededError(`Document limit reached (${quotas.maxDocuments}).`);
  }
  if (addedBytes > 0n && usage.bytes + addedBytes > BigInt(quotas.maxStorageBytes)) {
    throw new QuotaExceededError('Storage limit reached.');
  }
}

/**
 * Enforces per-owner limits before a write. `extraBytes` is the size about to be
 * added; updates exclude the replaced document's current size. Historical
 * versions are not counted. `countLimit` is skipped for updates.
 */
export async function assertWithinQuota(
  store: DocumentStorePort,
  quotas: QuotaLimits | undefined,
  extraBytes: number,
  options: { countLimit: boolean; replacingDocumentId?: string },
) {
  if (!quotas) return;

  const documents = await store.listDocuments();
  if (options.countLimit && documents.length >= quotas.maxDocuments) {
    throw new QuotaExceededError(`Document limit reached (${quotas.maxDocuments}).`);
  }

  const usedBytes = documents.reduce((total, document) => total + document.sizeInBytes, 0);
  const replacedBytes = options.replacingDocumentId
    ? documents.find((document) => document.id === options.replacingDocumentId)?.sizeInBytes ?? 0
    : 0;
  if (usedBytes - replacedBytes + extraBytes > quotas.maxStorageBytes) {
    throw new QuotaExceededError('Storage limit reached.');
  }
}

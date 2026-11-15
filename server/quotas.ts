import type { DocumentStorePort } from './types.ts';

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

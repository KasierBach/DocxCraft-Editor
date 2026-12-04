export type RecoverySourceKind = 'sample' | 'local-file' | 'saved-document';
export type RecoveryScope = 'local' | `account:${string}` | null;
type VerifiedRecoveryScope = NonNullable<RecoveryScope>;

export type RecoverySnapshot = {
  sourceKind: RecoverySourceKind;
  documentId: string | null;
  documentName: string;
  activeParaId: string | null;
  savedAt: string;
  buffer: ArrayBuffer;
};

export type RecoverySnapshotIdentity = Pick<
  RecoverySnapshot,
  'sourceKind' | 'documentId' | 'documentName'
>;

type StoredRecoverySnapshot = RecoverySnapshot & {
  key: string;
};

type FallbackSnapshot = Omit<StoredRecoverySnapshot, 'buffer'> & {
  bufferBase64: string;
};

const DATABASE_NAME = 'docx-editor';
const STORE_NAME = 'recovery-snapshots';
const DATABASE_VERSION = 1;
const FALLBACK_STORAGE_KEY = 'docx-editor/recovery-snapshots';
const LEGACY_FALLBACK_STORAGE_KEY = 'docx-editor/recovery-snapshot';
const MAX_FALLBACK_SNAPSHOTS = 5;

function snapshotKey(snapshot: RecoverySnapshotIdentity, scope: VerifiedRecoveryScope = 'local') {
  const key = snapshot.documentId
    ? `saved-document:${snapshot.documentId}`
    : `${snapshot.sourceKind}:${snapshot.documentName}`;
  return scope === 'local' ? key : `${scope}:${key}`;
}

export function sameRecoverySlot(left: RecoverySnapshotIdentity, right: RecoverySnapshotIdentity) {
  return snapshotKey(left) === snapshotKey(right);
}

function recoveryKeyRange(scope: VerifiedRecoveryScope) {
  // The upper bound is exclusive. ";" sorts directly after ":".
  return scope === 'local'
    ? IDBKeyRange.bound('local-file:', 'saved-document;', false, true)
    : IDBKeyRange.bound(`${scope}:`, `${scope};`, false, true);
}

function fallbackStorageKey(scope: VerifiedRecoveryScope) {
  return scope === 'local' ? FALLBACK_STORAGE_KEY : `${FALLBACK_STORAGE_KEY}/${scope}`;
}

/** The pre-IndexedDB single-slot format: one object under a singular key. */
type LegacyStoredSnapshot = {
  sourceKind?: RecoverySourceKind;
  documentId?: string | null;
  documentName?: string;
  activeParaId?: string | null;
  savedAt?: string;
  bufferBase64?: unknown;
};

function readLegacyEntry() {
  try {
    const raw = window.localStorage.getItem(LEGACY_FALLBACK_STORAGE_KEY);
    if (!raw) return null;

    const stored = JSON.parse(raw) as LegacyStoredSnapshot;
    return stored && typeof stored.bufferBase64 === 'string' ? stored : null;
  } catch {
    return null;
  }
}

function readLegacySnapshotKey() {
  const stored = readLegacyEntry();
  if (!stored) return null;

  return snapshotKey({
    sourceKind: stored.sourceKind ?? 'local-file',
    documentId: stored.documentId ?? null,
    documentName: stored.documentName ?? 'Recovered document',
  });
}

function readLegacyFallbackSnapshot(): RecoverySnapshot | null {
  const stored = readLegacyEntry();
  if (!stored) return null;

  try {
    return {
      sourceKind: stored.sourceKind ?? 'local-file',
      documentId: stored.documentId ?? null,
      documentName: stored.documentName ?? 'Recovered document',
      activeParaId: stored.activeParaId ?? null,
      savedAt: stored.savedAt ?? new Date(0).toISOString(),
      buffer: decodeArrayBuffer(stored.bufferBase64 as string),
    };
  } catch {
    return null;
  }
}

const BASE64_CHUNK_SIZE = 0x8000;

function encodeArrayBuffer(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';

  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK_SIZE) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + BASE64_CHUNK_SIZE));
  }

  return window.btoa(binary);
}

function decodeArrayBuffer(base64: string) {
  const binary = window.atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes.buffer;
}

function readFallbackSnapshots(scope: VerifiedRecoveryScope): FallbackSnapshot[] {
  try {
    const stored = JSON.parse(window.localStorage.getItem(fallbackStorageKey(scope)) ?? '[]');
    return Array.isArray(stored) ? stored : [];
  } catch {
    return [];
  }
}

function writeFallbackSnapshots(snapshots: FallbackSnapshot[], scope: VerifiedRecoveryScope) {
  const key = fallbackStorageKey(scope);
  const ordered = [...snapshots].sort((left, right) => left.savedAt.localeCompare(right.savedAt));

  // Serialize each entry exactly once; retries then only re-join shorter
  // slices instead of re-serializing the full multi-megabyte payload.
  const serializedEntries = ordered.map((snapshot) => JSON.stringify(snapshot));
  if (serializedEntries.length === 0) {
    window.localStorage.removeItem(key);
    return;
  }

  // Storage can be full or unavailable (private mode). Drop the oldest
  // entries until the payload fits. Never report success without a write.
  let lastError: unknown;
  for (let count = Math.min(serializedEntries.length, MAX_FALLBACK_SNAPSHOTS); count > 0; count -= 1) {
    try {
      window.localStorage.setItem(key, `[${serializedEntries.slice(-count).join(',')}]`);
      return;
    } catch (error) {
      if (!(error instanceof DOMException) || error.name !== 'QuotaExceededError') throw error;
      lastError = error;
      // Try again with fewer entries.
    }
  }
  throw lastError;
}

type RecoveryClearTarget = RecoverySnapshotIdentity & Partial<Pick<RecoverySnapshot, 'savedAt' | 'buffer'>>;

function matchesRecoverySnapshot(stored: RecoverySnapshot, expected: RecoveryClearTarget) {
  if (expected.savedAt !== undefined && stored.savedAt !== expected.savedAt) return false;
  if (!expected.buffer) return true;
  const actual = new Uint8Array(stored.buffer);
  const wanted = new Uint8Array(expected.buffer);
  return actual.length === wanted.length && actual.every((byte, index) => byte === wanted[index]);
}

function canUseIndexedDb() {
  return typeof window !== 'undefined' && typeof window.indexedDB !== 'undefined';
}

function requestResult<T>(request: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed.'));
  });
}

function transactionComplete(transaction: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB transaction failed.'));
    transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB transaction aborted.'));
  });
}

function openRecoveryDatabase() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = window.indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    let blocked = false;
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME, { keyPath: 'key' });
      }
    };
    request.onsuccess = () => {
      if (blocked) request.result.close();
      else resolve(request.result);
    };
    request.onerror = () => reject(request.error ?? new Error('Recovery database failed to open.'));
    request.onblocked = () => {
      blocked = true;
      reject(new Error('Recovery database is blocked by another tab.'));
    };
  });
}

function readFallbackSnapshotList(scope: VerifiedRecoveryScope): RecoverySnapshot[] {
  return readFallbackSnapshots(scope)
    .map(({ bufferBase64, key: _key, ...snapshot }) => {
      try {
        return { ...snapshot, buffer: decodeArrayBuffer(bufferBase64) };
      } catch {
        // Skip corrupt or legacy entries instead of failing the whole read.
        return null;
      }
    })
    .filter((snapshot): snapshot is RecoverySnapshot => snapshot !== null);
}

async function readIndexedDbSnapshots(scope: VerifiedRecoveryScope): Promise<RecoverySnapshot[]> {
  const database = await openRecoveryDatabase();
  try {
    const transaction = database.transaction(STORE_NAME, 'readonly');
    const stored = await requestResult<StoredRecoverySnapshot[]>(
      transaction.objectStore(STORE_NAME).getAll(recoveryKeyRange(scope)),
    );
    await transactionComplete(transaction);
    return stored.map(({ key: _key, ...snapshot }) => snapshot);
  } finally {
    database.close();
  }
}

/**
 * Every stored draft, newest first, keyed so one document's draft never shadows
 * another's. A pre-IndexedDB single-slot entry still loads; a newer primary
 * entry for the same key wins over it.
 */
async function readAllRecoverySnapshots(scope: RecoveryScope): Promise<RecoverySnapshot[]> {
  if (typeof window === 'undefined' || scope === null) return [];

  const primary = canUseIndexedDb() ? await readIndexedDbSnapshots(scope) : readFallbackSnapshotList(scope);
  const legacy = scope === 'local' ? readLegacyFallbackSnapshot() : null;
  const byKey = new Map<string, RecoverySnapshot>();

  if (legacy) byKey.set(snapshotKey(legacy), legacy);
  for (const snapshot of primary) byKey.set(snapshotKey(snapshot), snapshot);

  return [...byKey.values()].sort((left, right) => right.savedAt.localeCompare(left.savedAt));
}

/** Recoverable drafts in the active scope, newest first. */
export async function listRecoverySnapshots(scope: RecoveryScope = 'local'): Promise<RecoverySnapshot[]> {
  return readAllRecoverySnapshots(scope);
}

export function recoverySnapshotIdentityFromSearch(search: string): RecoverySnapshotIdentity | null {
  const params = new URLSearchParams(search);
  const sourceKind = params.get('recoverySource');
  const documentName = params.get('recoveryName')?.trim();

  if (
    (sourceKind !== 'sample' && sourceKind !== 'local-file' && sourceKind !== 'saved-document') ||
    !documentName
  ) {
    return null;
  }

  return {
    sourceKind,
    documentId: params.get('recoveryDocumentId')?.trim() || null,
    documentName,
  };
}

export async function readRecoverySnapshot(
  identity?: RecoverySnapshotIdentity | null,
  scope: RecoveryScope = 'local',
): Promise<RecoverySnapshot | null> {
  const snapshots = await readAllRecoverySnapshots(scope);
  if (!identity) return snapshots[0] ?? null;

  const key = snapshotKey(identity);
  return snapshots.find((snapshot) => snapshotKey(snapshot) === key) ?? null;
}

export async function saveRecoverySnapshot(snapshot: RecoverySnapshot, scope: RecoveryScope = 'local'): Promise<void> {
  if (typeof window === 'undefined') return;
  if (scope === null) throw new Error('The recovery scope has not been verified.');

  const key = snapshotKey(snapshot, scope);
  if (!canUseIndexedDb()) {
    const next = readFallbackSnapshots(scope).filter((stored) => stored.key !== key);
    next.push({ ...snapshot, key, bufferBase64: encodeArrayBuffer(snapshot.buffer) });
    writeFallbackSnapshots(next, scope);
    return;
  }

  const database = await openRecoveryDatabase();
  try {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    transaction.objectStore(STORE_NAME).put({ ...snapshot, key } satisfies StoredRecoverySnapshot);
    await transactionComplete(transaction);
  } finally {
    database.close();
  }
}

export async function clearRecoverySnapshot(
  snapshot?: RecoveryClearTarget,
  scope: RecoveryScope = 'local',
): Promise<void> {
  if (typeof window === 'undefined' || scope === null) return;

  const legacy = scope === 'local' ? readLegacyFallbackSnapshot() : null;
  if (scope === 'local' && (!snapshot || (readLegacySnapshotKey() === snapshotKey(snapshot) && legacy && matchesRecoverySnapshot(legacy, snapshot)))) {
    try {
      window.localStorage.removeItem(LEGACY_FALLBACK_STORAGE_KEY);
    } catch {
      // Storage can be unavailable; the primary store still clears.
    }
  }

  if (!canUseIndexedDb()) {
    if (!snapshot) {
      window.localStorage.removeItem(fallbackStorageKey(scope));
      return;
    }

    const key = snapshotKey(snapshot, scope);
    writeFallbackSnapshots(readFallbackSnapshots(scope).filter((stored) => {
      if (stored.key !== key) return true;
      try {
        return !matchesRecoverySnapshot({ ...stored, buffer: decodeArrayBuffer(stored.bufferBase64) }, snapshot);
      } catch { return false; }
    }), scope);
    return;
  }

  const database = await openRecoveryDatabase();
  try {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    const complete = transactionComplete(transaction);
    const store = transaction.objectStore(STORE_NAME);
    const key = snapshot && snapshotKey(snapshot, scope);
    if (snapshot && key && (snapshot.savedAt !== undefined || snapshot.buffer)) {
      // Compare and delete in the same transaction. An old completion must
      // not remove a newer checkpoint made by this editor or another tab.
      const read = store.get(key);
      read.onsuccess = () => {
        if (read.result && matchesRecoverySnapshot(read.result, snapshot)) store.delete(key);
      };
    } else if (key) store.delete(key);
    else store.delete(recoveryKeyRange(scope));
    await complete;
  } finally {
    database.close();
  }
}

function transferredDraft<T extends RecoverySnapshotIdentity & { key: string }>(
  draft: T,
  scope: VerifiedRecoveryScope,
  usedKeys: Set<IDBValidKey>,
): T {
  let moved = { ...draft, key: snapshotKey(draft, scope) };
  for (let suffix = 1; usedKeys.has(moved.key); suffix += 1) {
    // A same-name sample or local file may contain different work.
    const name = draft.documentName.replace(/\.docx$/i, '').slice(0, 210);
    const copy = {
      ...draft,
      sourceKind: 'local-file' as const,
      documentId: null,
      documentName: `${name} (guest ${suffix}).docx`,
    };
    moved = { ...copy, key: snapshotKey(copy, scope) };
  }
  usedKeys.add(moved.key);
  return moved;
}

/** Move drafts only after the session API confirms which guest was merged. */
export async function transferGuestRecoverySnapshots(
  from: `account:${string}`,
  to: `account:${string}`,
): Promise<void> {
  if (from === to) return;
  if (!canUseIndexedDb()) {
    const guests = readFallbackSnapshots(from);
    const existing = readFallbackSnapshots(to);
    const count = Math.min(guests.length, MAX_FALLBACK_SNAPSHOTS - existing.length);
    if (count <= 0) return;
    const keys = new Set<IDBValidKey>(existing.map((draft) => draft.key));
    const moved = guests.slice(0, count).map((draft) => transferredDraft(draft, to, keys));
    window.localStorage.setItem(fallbackStorageKey(to), JSON.stringify([...existing, ...moved]));
    writeFallbackSnapshots(guests.slice(count), from);
    return;
  }

  const database = await openRecoveryDatabase();
  try {
    const transaction = database.transaction(STORE_NAME, 'readwrite');
    const complete = transactionComplete(transaction);
    const store = transaction.objectStore(STORE_NAME);
    const targetKeys = store.getAllKeys(recoveryKeyRange(to));
    const guestDrafts = store.getAll(recoveryKeyRange(from));
    guestDrafts.onsuccess = () => {
      const keys = new Set(targetKeys.result);
      for (const draft of guestDrafts.result as StoredRecoverySnapshot[]) {
        store.put(transferredDraft(draft, to, keys));
        store.delete(draft.key);
      }
    };
    await complete;
  } finally {
    database.close();
  }
}

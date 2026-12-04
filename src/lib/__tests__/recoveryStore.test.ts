import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  clearRecoverySnapshot,
  listRecoverySnapshots,
  recoverySnapshotIdentityFromSearch,
  readRecoverySnapshot,
  saveRecoverySnapshot,
  transferGuestRecoverySnapshots,
  type RecoverySnapshot,
} from '../recoveryStore';

function snapshot(overrides: Partial<RecoverySnapshot> = {}): RecoverySnapshot {
  return {
    sourceKind: 'saved-document',
    documentId: 'doc-1',
    documentName: 'Proposal.docx',
    activeParaId: null,
    savedAt: '2026-05-25T11:00:00.000Z',
    buffer: new Uint8Array([1, 2, 3, 4]).buffer,
    ...overrides,
  };
}

// Only IDB's event seam is controlled. Native browser tests exercise storage.
function idbWriteEvents() {
  const put = vi.fn();
  const close = vi.fn();
  const transaction: Partial<IDBTransaction> = {
    objectStore: () => ({ put } as unknown as IDBObjectStore),
  };
  const database = { transaction: () => transaction, close };
  const opened = { result: database } as unknown as IDBOpenDBRequest;
  vi.stubGlobal('indexedDB', { open: () => opened });
  const open = () => opened.onsuccess?.call(opened, new Event('success'));
  return { opened, transaction, open, put, close };
}

describe('recoveryStore', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    window.localStorage.clear();
    await clearRecoverySnapshot();
  });

  it('isolates fallback drafts and keeps both versions of a same-name guest draft', async () => {
    const draft = snapshot({ sourceKind: 'sample', documentId: null, documentName: 'Sample.docx' });
    const guest = { ...draft, buffer: new Uint8Array([11]).buffer };
    const account = { ...draft, buffer: new Uint8Array([22]).buffer };
    await saveRecoverySnapshot(draft);
    await saveRecoverySnapshot(guest, 'account:guest');
    await saveRecoverySnapshot(account, 'account:owner');

    expect(await readRecoverySnapshot(draft, 'account:guest')).toEqual(guest);
    expect(await readRecoverySnapshot(draft, 'account:owner')).toEqual(account);
    expect(await readRecoverySnapshot(draft, 'account:other')).toBeNull();
    expect(await listRecoverySnapshots(null)).toEqual([]);
    await expect(saveRecoverySnapshot(guest, null)).rejects.toThrow('not been verified');
    await transferGuestRecoverySnapshots('account:guest', 'account:owner');
    await transferGuestRecoverySnapshots('account:guest', 'account:owner');

    expect(await listRecoverySnapshots('account:guest')).toEqual([]);
    expect(await readRecoverySnapshot(draft, 'account:owner')).toEqual(account);
    expect(await listRecoverySnapshots('account:owner')).toEqual(expect.arrayContaining([
      { ...guest, sourceKind: 'local-file', documentName: 'Sample (guest 1).docx' },
    ]));
    expect(await listRecoverySnapshots('account:owner')).toHaveLength(2);
    await clearRecoverySnapshot(undefined, 'account:owner');
    expect(await listRecoverySnapshots()).toEqual([draft]);
  });

  it('round-trips a recovery snapshot', async () => {
    await saveRecoverySnapshot(snapshot());

    const stored = await readRecoverySnapshot();

    expect(stored?.documentId).toBe('doc-1');
    expect(Array.from(new Uint8Array(stored?.buffer ?? new ArrayBuffer(0)))).toEqual([1, 2, 3, 4]);
  });

  it('keeps per-document snapshots and clears only the selected document', async () => {
    await saveRecoverySnapshot(snapshot({ savedAt: '2026-05-25T10:00:00.000Z' }));
    await saveRecoverySnapshot(
      snapshot({
        documentId: 'doc-2',
        documentName: 'Second.docx',
        savedAt: '2026-05-25T11:00:00.000Z',
      }),
    );
    expect((await readRecoverySnapshot())?.documentId).toBe('doc-2');

    await clearRecoverySnapshot(snapshot({ documentId: 'doc-2', documentName: 'Second.docx' }));
    expect((await readRecoverySnapshot())?.documentId).toBe('doc-1');
  });

  it('clears every stored snapshot', async () => {
    await saveRecoverySnapshot(snapshot({ sourceKind: 'sample', documentId: null }));

    await clearRecoverySnapshot();
    expect(await readRecoverySnapshot()).toBeNull();
  });

  it('returns the most recently saved snapshot across documents', async () => {
    await saveRecoverySnapshot(snapshot({ documentId: 'doc-a', savedAt: '2026-05-25T10:00:00.000Z' }));
    await saveRecoverySnapshot(snapshot({ documentId: 'doc-b', savedAt: '2026-05-25T12:00:00.000Z' }));
    await saveRecoverySnapshot(snapshot({ documentId: 'doc-c', savedAt: '2026-05-25T11:00:00.000Z' }));

    expect((await readRecoverySnapshot())?.documentId).toBe('doc-b');
  });

  it('reads the exact draft selected by the profile link', async () => {
    await saveRecoverySnapshot(snapshot({ documentId: 'doc-a', savedAt: '2026-05-25T10:00:00.000Z' }));
    await saveRecoverySnapshot(snapshot({ documentId: 'doc-b', savedAt: '2026-05-25T12:00:00.000Z' }));

    const identity = recoverySnapshotIdentityFromSearch(
      '?recoverySource=saved-document&recoveryName=Proposal.docx&recoveryDocumentId=doc-a',
    );

    expect(identity).toEqual({
      sourceKind: 'saved-document',
      documentId: 'doc-a',
      documentName: 'Proposal.docx',
    });
    expect((await readRecoverySnapshot(identity))?.documentId).toBe('doc-a');
  });

  it('lists every draft, newest first, so a count is real', async () => {
    await saveRecoverySnapshot(snapshot({ documentId: 'doc-a', savedAt: '2026-05-25T10:00:00.000Z' }));
    await saveRecoverySnapshot(snapshot({ documentId: 'doc-b', savedAt: '2026-05-25T12:00:00.000Z' }));
    await saveRecoverySnapshot(snapshot({ documentId: 'doc-c', savedAt: '2026-05-25T11:00:00.000Z' }));

    const snapshots = await listRecoverySnapshots();
    expect(snapshots.map((entry) => entry.documentId)).toEqual(['doc-b', 'doc-c', 'doc-a']);
  });

  it('loads a legacy single-slot entry and clears it', async () => {
    vi.stubGlobal('indexedDB', undefined);
    const bytes = new TextEncoder().encode('legacy-bytes');
    window.localStorage.setItem(
      'docx-editor/recovery-snapshot',
      JSON.stringify({
        sourceKind: 'local-file',
        documentId: null,
        documentName: 'Legacy.docx',
        activeParaId: 'p-1',
        savedAt: '2026-05-20T09:00:00.000Z',
        bufferBase64: btoa('legacy-bytes'),
      }),
    );

    const stored = await readRecoverySnapshot();
    expect(stored?.documentName).toBe('Legacy.docx');
    expect(stored?.activeParaId).toBe('p-1');
    expect(Array.from(new Uint8Array(stored?.buffer ?? new ArrayBuffer(0)))).toEqual(
      Array.from(bytes),
    );
    expect(await listRecoverySnapshots()).toHaveLength(1);

    await clearRecoverySnapshot({ sourceKind: 'local-file', documentId: null, documentName: 'Legacy.docx' });
    expect(window.localStorage.getItem('docx-editor/recovery-snapshot')).toBeNull();
    expect(await readRecoverySnapshot()).toBeNull();
  });

  it('keeps a legacy entry separate from a newer per-document draft', async () => {
    vi.stubGlobal('indexedDB', undefined);
    window.localStorage.setItem(
      'docx-editor/recovery-snapshot',
      JSON.stringify({
        sourceKind: 'sample',
        documentId: null,
        documentName: 'Legacy.docx',
        activeParaId: null,
        savedAt: '2026-05-20T09:00:00.000Z',
        bufferBase64: btoa('legacy'),
      }),
    );
    await saveRecoverySnapshot(snapshot({ documentId: 'doc-1', savedAt: '2026-05-25T11:00:00.000Z' }));

    const snapshots = await listRecoverySnapshots();
    expect(snapshots).toHaveLength(2);
    expect(snapshots[0]?.documentId).toBe('doc-1');
  });

  it('keys unsaved drafts by source kind and name', async () => {
    await saveRecoverySnapshot(
      snapshot({
        sourceKind: 'local-file',
        documentId: null,
        documentName: 'Draft.docx',
        savedAt: '2026-05-25T10:00:00.000Z',
      }),
    );
    await saveRecoverySnapshot(
      snapshot({
        sourceKind: 'sample',
        documentId: null,
        documentName: 'Built-in sample.docx',
        savedAt: '2026-05-25T11:00:00.000Z',
      }),
    );

    expect((await readRecoverySnapshot())?.documentName).toBe('Built-in sample.docx');

    await clearRecoverySnapshot({
      sourceKind: 'sample',
      documentId: null,
      documentName: 'Built-in sample.docx',
    });

    expect((await readRecoverySnapshot())?.documentName).toBe('Draft.docx');
  });

  it('overwrites the snapshot for the same document key', async () => {
    await saveRecoverySnapshot(snapshot({ buffer: new Uint8Array([1]).buffer }));
    await saveRecoverySnapshot(snapshot({ savedAt: '2026-05-25T12:00:00.000Z', buffer: new Uint8Array([9, 9]).buffer }));

    const stored = await readRecoverySnapshot();
    expect(Array.from(new Uint8Array(stored?.buffer ?? new ArrayBuffer(0)))).toEqual([9, 9]);
  });

  it('round-trips an empty buffer', async () => {
    await saveRecoverySnapshot(snapshot({ buffer: new ArrayBuffer(0) }));

    const stored = await readRecoverySnapshot();
    expect(stored?.buffer.byteLength).toBe(0);
  });

  it('round-trips a buffer larger than one base64 chunk with arbitrary bytes', async () => {
    const bytes = new Uint8Array(50_000);
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = (index * 31 + 7) % 256;
    }

    await saveRecoverySnapshot(snapshot({ buffer: bytes.buffer }));

    const stored = await readRecoverySnapshot();
    expect(Array.from(new Uint8Array(stored?.buffer ?? new ArrayBuffer(0)))).toEqual(
      Array.from(bytes),
    );
  });

  it('preserves the active paragraph id and save timestamp', async () => {
    await saveRecoverySnapshot(
      snapshot({ activeParaId: 'para-42', savedAt: '2026-05-25T09:30:00.000Z' }),
    );

    const stored = await readRecoverySnapshot();
    expect(stored?.activeParaId).toBe('para-42');
    expect(stored?.savedAt).toBe('2026-05-25T09:30:00.000Z');
  });

  it('skips corrupt localStorage fallback entries instead of failing the read', async () => {
    vi.stubGlobal('indexedDB', undefined);
    const validBuffer = btoa('docx-bytes');
    window.localStorage.setItem(
      'docx-editor/recovery-snapshots',
      JSON.stringify([
        {
          sourceKind: 'sample',
          documentId: null,
          documentName: 'Broken.docx',
          activeParaId: null,
          savedAt: '2026-05-25T12:00:00.000Z',
          key: 'sample:Broken.docx',
          bufferBase64: 'not-valid-base64!!!',
        },
        {
          sourceKind: 'sample',
          documentId: null,
          documentName: 'Valid.docx',
          activeParaId: null,
          savedAt: '2026-05-25T11:00:00.000Z',
          key: 'sample:Valid.docx',
          bufferBase64: validBuffer,
        },
      ]),
    );

    const stored = await readRecoverySnapshot();
    expect(stored?.documentName).toBe('Valid.docx');
  });

  it('rejects a failed fallback write instead of advertising uncommitted recovery', async () => {
    vi.stubGlobal('indexedDB', undefined);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    });

    await expect(saveRecoverySnapshot(snapshot())).rejects.toMatchObject({ name: 'QuotaExceededError' });
    expect(await readRecoverySnapshot()).toBeNull();
  });

  it('does not let cleanup of an old snapshot delete newer bytes for the same document', async () => {
    const older = snapshot();
    const newer = snapshot({ savedAt: '2026-05-25T12:00:00.000Z', buffer: new Uint8Array([9]).buffer });
    await saveRecoverySnapshot(older);
    await saveRecoverySnapshot(newer);
    await clearRecoverySnapshot(older);
    expect((await readRecoverySnapshot())?.buffer).toEqual(new Uint8Array([9]).buffer);
    await clearRecoverySnapshot(newer);
    expect(await readRecoverySnapshot()).toBeNull();
  });

  it('keeps different bytes even when two snapshots share a millisecond timestamp', async () => {
    const older = snapshot();
    await saveRecoverySnapshot(snapshot({ buffer: new Uint8Array([9]).buffer }));
    await clearRecoverySnapshot(older);
    expect((await readRecoverySnapshot())?.buffer).toEqual(new Uint8Array([9]).buffer);
  });

  it('clears the last fallback entry durably instead of only clearing hook state', async () => {
    await saveRecoverySnapshot(snapshot());
    await clearRecoverySnapshot({ sourceKind: 'saved-document', documentId: 'doc-1', documentName: 'Proposal.docx' });
    expect(await readRecoverySnapshot()).toBeNull();
    expect(window.localStorage.getItem('docx-editor/recovery-snapshots')).toBeNull();
  });

  it('waits for transaction complete before acknowledging an IndexedDB write', async () => {
    const events = idbWriteEvents();
    let acknowledged = false;
    const saved = saveRecoverySnapshot(snapshot()).then(() => { acknowledged = true; });
    events.open();
    await Promise.resolve();
    expect(events.put).toHaveBeenCalledWith(expect.objectContaining({ key: 'saved-document:doc-1', buffer: new Uint8Array([1, 2, 3, 4]).buffer }));
    expect(acknowledged).toBe(false);
    events.transaction.oncomplete?.call(events.transaction as IDBTransaction, new Event('complete'));
    await saved;
    expect(acknowledged).toBe(true);
    expect(events.close).toHaveBeenCalledTimes(1);
  });

  it.each(['onabort', 'onerror'] as const)('rejects IndexedDB %s and closes the connection', async (event) => {
    const events = idbWriteEvents();
    const saved = saveRecoverySnapshot(snapshot());
    const rejected = expect(saved).rejects.toThrow(/transaction (aborted|failed)/);
    events.open();
    await Promise.resolve();
    events.transaction[event]?.call(events.transaction as IDBTransaction, new Event(event.slice(2)));
    await rejected;
    expect(events.close).toHaveBeenCalledTimes(1);
  });

  it('closes a late successful connection after a blocked open already rejected', async () => {
    const events = idbWriteEvents();
    const rejected = expect(saveRecoverySnapshot(snapshot())).rejects.toThrow(/blocked by another tab/);
    events.opened.onblocked?.call(events.opened, new Event('blocked') as IDBVersionChangeEvent);
    await rejected;
    events.open();
    expect(events.close).toHaveBeenCalledTimes(1);
    expect(events.put).not.toHaveBeenCalled();
  });
});

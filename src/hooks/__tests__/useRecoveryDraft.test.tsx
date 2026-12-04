import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useRecoveryDraft } from '../useRecoveryDraft';
import { clearRecoverySnapshot, listRecoverySnapshots, saveRecoverySnapshot, type RecoverySnapshot } from '../../lib/recoveryStore';
import * as recoveryStore from '../../lib/recoveryStore';

describe('useRecoveryDraft', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    await clearRecoverySnapshot();
  });

  it('retires a restored draft in the old slot only after its replacement is written', async () => {
    const original: RecoverySnapshot = {
      sourceKind: 'sample', documentId: null, documentName: 'Draft.docx',
      activeParaId: null, savedAt: '2026-10-04T01:00:00.000Z', buffer: new Uint8Array([1]).buffer,
    };
    await saveRecoverySnapshot(original);
    const latest = new Uint8Array([2]).buffer;
    const getBuffer = vi.fn().mockResolvedValueOnce(null).mockResolvedValue(latest);
    const { result } = renderHook(() => useRecoveryDraft({
      sourceKind: 'local-file', documentId: null, documentName: 'Draft.docx',
      activeParaId: null, isDirty: true, getBuffer, restoredDraft: original,
    }));
    await act(async () => { expect(await result.current.checkpointRecovery()).toBe('failed'); });
    expect(await listRecoverySnapshots()).toEqual([original]);

    await act(async () => { expect(await result.current.checkpointRecovery()).toBe('saved'); });
    expect(await listRecoverySnapshots()).toEqual([
      expect.objectContaining({ sourceKind: 'local-file', buffer: latest }),
    ]);
  });

  it('autosaves a recovery snapshot after the delay when dirty', async () => {
    const getBuffer = vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3]).buffer);
    const { result } = renderHook(() =>
      useRecoveryDraft({
        sourceKind: 'saved-document',
        documentId: 'doc-1',
        documentName: 'Proposal.docx',
        activeParaId: 'para-1',
        isDirty: true,
        getBuffer,
        autosaveDelayMs: 2000,
      }),
    );

    await act(async () => {
      vi.advanceTimersByTime(2000);
      await Promise.resolve();
    });

    expect(getBuffer).toHaveBeenCalledTimes(1);
    expect(result.current.recoverySnapshot?.documentId).toBe('doc-1');
    expect(Array.from(new Uint8Array(result.current.recoverySnapshot?.buffer ?? new ArrayBuffer(0)))).toEqual([1, 2, 3]);
  });

  it('clears a stored recovery snapshot', async () => {
    const getBuffer = vi.fn().mockResolvedValue(new Uint8Array([4, 5]).buffer);
    const { result } = renderHook(() =>
      useRecoveryDraft({
        sourceKind: 'sample',
        documentId: null,
        documentName: 'Built-in sample.docx',
        activeParaId: null,
        isDirty: true,
        getBuffer,
        autosaveDelayMs: 1000,
      }),
    );

    await act(async () => {
      vi.advanceTimersByTime(1000);
      await Promise.resolve();
    });

    expect(result.current.recoverySnapshot).not.toBeNull();

    await act(async () => {
      await result.current.discardRecovery();
    });

    expect(result.current.recoverySnapshot).toBeNull();
  });

  it('flushes recovery immediately when the page is hidden', async () => {
    const getBuffer = vi.fn().mockResolvedValue(new Uint8Array([8, 9, 10]).buffer);
    const { result } = renderHook(() =>
      useRecoveryDraft({
        sourceKind: 'sample',
        documentId: null,
        documentName: 'Built-in sample.docx',
        activeParaId: 'para-2',
        isDirty: true,
        getBuffer,
        autosaveDelayMs: 10000,
      }),
    );

    await act(async () => {
      window.dispatchEvent(new Event('pagehide'));
      await Promise.resolve();
    });

    expect(getBuffer).toHaveBeenCalledTimes(1);
    expect(Array.from(new Uint8Array(result.current.recoverySnapshot?.buffer ?? new ArrayBuffer(0)))).toEqual([8, 9, 10]);
  });

  it('does not resurrect a discarded draft when its export completes late', async () => {
    let resolve!: (value: ArrayBuffer) => void;
    const buffer = new Promise<ArrayBuffer>((yes) => { resolve = yes; });
    const { result } = renderHook(() => useRecoveryDraft({
      sourceKind: 'saved-document', documentId: 'doc-a', documentName: 'A.docx',
      activeParaId: null, isDirty: true, getBuffer: () => buffer,
    }));
    await act(async () => { window.dispatchEvent(new Event('pagehide')); });
    let discard!: Promise<void>;
    act(() => { discard = result.current.discardRecovery(); });
    await act(async () => { resolve(new Uint8Array([1]).buffer); await discard; });
    expect(await listRecoverySnapshots()).toEqual([]);
    expect(result.current.recoverySnapshot).toBeNull();
  });

  it.each(['switch', 'unmount'] as const)('does not write late exported bytes under A after %s', async (action) => {
    let resolve!: (value: ArrayBuffer) => void;
    const pending = new Promise<ArrayBuffer>((yes) => { resolve = yes; });
    const getBuffer = vi.fn().mockReturnValueOnce(pending).mockResolvedValue(new Uint8Array([2]).buffer);
    const { result, rerender, unmount } = renderHook(({ id }) => useRecoveryDraft({
      sourceKind: 'saved-document', documentId: id, documentName: `${id}.docx`,
      activeParaId: null, isDirty: true, getBuffer,
    }), { initialProps: { id: 'doc-a' } });
    await act(async () => { window.dispatchEvent(new Event('pagehide')); });
    if (action === 'switch') rerender({ id: 'doc-b' });
    else unmount();
    await act(async () => { resolve(new Uint8Array([2]).buffer); await pending; });
    expect(await listRecoverySnapshots()).toEqual([]);
    if (action === 'switch') {
      await act(async () => { window.dispatchEvent(new Event('pagehide')); });
      expect(result.current.recoverySnapshot?.documentId).toBe('doc-b');
      expect((await listRecoverySnapshots())[0]?.buffer).toEqual(new Uint8Array([2]).buffer);
    }
  });

  it('checkpoints B on pagehide while the abandoned export of A is still pending', async () => {
    let resolveA!: (value: ArrayBuffer) => void;
    const pendingA = new Promise<ArrayBuffer>((yes) => { resolveA = yes; });
    const bufferB = new Uint8Array([2]).buffer;
    const getBuffer = vi.fn().mockReturnValueOnce(pendingA).mockResolvedValue(bufferB);
    const { result, rerender } = renderHook(({ id }) => useRecoveryDraft({
      sourceKind: 'saved-document', documentId: id, documentName: `${id}.docx`,
      activeParaId: null, isDirty: true, getBuffer,
    }), { initialProps: { id: 'doc-a' } });
    await act(async () => { window.dispatchEvent(new Event('pagehide')); });
    rerender({ id: 'doc-b' });
    await act(async () => { window.dispatchEvent(new Event('pagehide')); });
    expect(getBuffer).toHaveBeenCalledTimes(2);
    expect(result.current.recoverySnapshot?.documentId).toBe('doc-b');
    expect((await listRecoverySnapshots())[0]?.buffer).toEqual(bufferB);
    await act(async () => { resolveA(new Uint8Array([1]).buffer); await pendingA; });
    expect((await listRecoverySnapshots()).map((snapshot) => snapshot.documentId)).toEqual(['doc-b']);
    expect(result.current.recoverySnapshot?.buffer).toEqual(bufferB);
  });

  it('does not advertise a snapshot saved when fallback storage rejects it', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Storage denied', 'SecurityError');
    });
    const getBuffer = vi.fn().mockResolvedValue(new Uint8Array([8]).buffer);
    const { result } = renderHook(() => useRecoveryDraft({
      sourceKind: 'sample', documentId: null, documentName: 'Draft.docx',
      activeParaId: null, isDirty: true, getBuffer,
    }));
    await act(async () => { window.dispatchEvent(new Event('pagehide')); });
    expect(result.current.recoverySnapshot).toBeNull();
    expect(await listRecoverySnapshots()).toEqual([]);
  });

  it.each(['doc-a', 'doc-b'])('discards only %s while A awaits its storage acknowledgement', async (discardId) => {
    const realSave = recoveryStore.saveRecoverySnapshot;
    const bufferA = new Uint8Array([1]).buffer;
    const bufferB = new Uint8Array([2]).buffer;
    await realSave({ sourceKind: 'saved-document', documentId: 'doc-b', documentName: 'doc-b.docx',
      activeParaId: null, savedAt: '2026-10-04T00:00:00.000Z', buffer: bufferB });
    let acknowledge!: () => void;
    const pendingAcknowledgement = new Promise<void>((resolve) => { acknowledge = resolve; });
    vi.spyOn(recoveryStore, 'saveRecoverySnapshot').mockImplementation(async (snapshot) => {
      await realSave(snapshot);
      await pendingAcknowledgement;
    });
    const getBuffer = async () => bufferA;
    const { result, rerender } = renderHook(({ id, dirty }) => useRecoveryDraft({
      sourceKind: 'saved-document', documentId: id, documentName: `${id}.docx`,
      activeParaId: null, isDirty: dirty, getBuffer,
    }), { initialProps: { id: 'doc-a', dirty: true } });
    await act(async () => { window.dispatchEvent(new Event('pagehide')); });
    expect((await listRecoverySnapshots()).map((snapshot) => snapshot.documentId).sort()).toEqual(['doc-a', 'doc-b']);
    rerender({ id: 'doc-b', dirty: false });
    let discard!: Promise<void>;
    act(() => { discard = result.current.discardRecovery({
      sourceKind: 'saved-document', documentId: discardId, documentName: `${discardId}.docx`,
    }); });
    await act(async () => { acknowledge(); await discard; });
    const snapshots = await listRecoverySnapshots();
    expect(snapshots.map((snapshot) => snapshot.documentId)).toEqual([discardId === 'doc-a' ? 'doc-b' : 'doc-a']);
    expect(snapshots[0]?.buffer).toEqual(discardId === 'doc-a' ? bufferB : bufferA);
    expect(result.current.recoverySnapshot?.documentId).toBe(snapshots[0]?.documentId);
  });

  it('removes hidden-page listeners and timers on unmount', async () => {
    const getBuffer = vi.fn().mockResolvedValue(new Uint8Array([8]).buffer);
    const { unmount } = renderHook(() => useRecoveryDraft({
      sourceKind: 'sample', documentId: null, documentName: 'Draft.docx',
      activeParaId: null, isDirty: true, getBuffer, autosaveDelayMs: 1000,
    }));
    unmount();
    await act(async () => {
      window.dispatchEvent(new Event('pagehide'));
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(getBuffer).not.toHaveBeenCalled();
    expect(await listRecoverySnapshots()).toEqual([]);
  });
});

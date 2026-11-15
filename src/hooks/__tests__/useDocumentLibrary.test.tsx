import { act, renderHook } from '@testing-library/react';
import { waitFor } from '@testing-library/dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useDocumentLibrary } from '../useDocumentLibrary';
import type {
  SavedDocumentSummary,
  SavedDocumentVersionSummary,
} from '../../lib/documentApi';

function createApi() {
  return {
    listDocuments: vi.fn(),
    listDocumentVersions: vi.fn(),
    saveDocument: vi.fn(),
    readDocumentContent: vi.fn(),
    readDocumentVersionContent: vi.fn(),
    renameDocument: vi.fn(),
    deleteDocument: vi.fn(),
    duplicateDocument: vi.fn(),
  };
}

const EXISTING_DOCUMENT: SavedDocumentSummary = {
  id: 'doc-1',
  name: 'Proposal.docx',
  createdAt: '2026-05-25T05:20:00.000Z',
  updatedAt: '2026-05-25T05:21:00.000Z',
  sizeInBytes: 1024,
  lastOpenedAt: null,
  versionCount: 1,
  deletedAt: null,
};

const EXISTING_VERSIONS: SavedDocumentVersionSummary[] = [
  {
    id: 'ver-1',
    documentId: 'doc-1',
    name: 'Proposal.docx',
    createdAt: '2026-05-25T05:21:00.000Z',
    sizeInBytes: 1024,
  },
];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe('useDocumentLibrary', () => {
  let api: ReturnType<typeof createApi>;

  beforeEach(() => {
    api = createApi();
    api.listDocuments.mockResolvedValue([EXISTING_DOCUMENT]);
    api.listDocumentVersions.mockResolvedValue(EXISTING_VERSIONS);
  });

  it('keeps B active when a pending save of A completes', async () => {
    const other = { ...EXISTING_DOCUMENT, id: 'doc-2', name: 'Other.docx', revision: 8 };
    const pending = deferred<SavedDocumentSummary>();
    api.listDocuments.mockResolvedValue([EXISTING_DOCUMENT, other]);
    api.readDocumentContent.mockResolvedValue(new Uint8Array([2]).buffer);
    api.saveDocument.mockReturnValue(pending.promise);
    const { result } = renderHook(() => useDocumentLibrary({ initialDocumentName: 'Draft.docx', api }));
    await waitFor(() => expect(result.current.isLoadingDocuments).toBe(false));
    await act(async () => { await result.current.openSavedDocument('doc-1'); });
    let save!: Promise<SavedDocumentSummary>;
    act(() => { save = result.current.saveCurrentDocument(new Uint8Array([1]).buffer); });
    await act(async () => { await result.current.openSavedDocument('doc-2'); });
    await act(async () => { pending.resolve({ ...EXISTING_DOCUMENT, revision: 2 }); await save; });
    expect(result.current.currentDocumentId).toBe('doc-2');
    expect(result.current.documentName).toBe('Other.docx');
    api.saveDocument.mockResolvedValue({ ...other, revision: 9 });
    await act(async () => { await result.current.saveCurrentDocument(new Uint8Array([3]).buffer); });
    expect(api.saveDocument).toHaveBeenLastCalledWith({ id: 'doc-2', name: 'Other.docx', revision: 8, buffer: new Uint8Array([3]).buffer });
  });

  it('does not let a late open of A replace a newer open of B', async () => {
    const other = { ...EXISTING_DOCUMENT, id: 'doc-2', name: 'Other.docx' };
    const pending = deferred<ArrayBuffer>();
    api.listDocuments.mockResolvedValue([EXISTING_DOCUMENT, other]);
    api.readDocumentContent.mockImplementation((id) => id === 'doc-1' ? pending.promise : Promise.resolve(new Uint8Array([2]).buffer));
    const { result } = renderHook(() => useDocumentLibrary({ initialDocumentName: 'Draft.docx', api }));
    await waitFor(() => expect(result.current.isLoadingDocuments).toBe(false));
    let open!: Promise<unknown>;
    act(() => { open = result.current.openSavedDocument('doc-1').catch((error: unknown) => error); });
    await act(async () => { await result.current.openSavedDocument('doc-2'); });
    await act(async () => { pending.resolve(new Uint8Array([1]).buffer); await open; });
    expect(result.current.currentDocumentId).toBe('doc-2');
    expect(result.current.documentName).toBe('Other.docx');
  });

  it('does not return stale reopened A after its version refresh settles behind B', async () => {
    const other = { ...EXISTING_DOCUMENT, id: 'doc-2', name: 'Other.docx' };
    api.listDocuments.mockResolvedValue([EXISTING_DOCUMENT, other]);
    api.readDocumentContent.mockImplementation(async (id) => new Uint8Array([id === 'doc-1' ? 1 : 2]).buffer);
    const { result } = renderHook(() => useDocumentLibrary({ initialDocumentName: 'Draft.docx', api }));
    await waitFor(() => expect(result.current.isLoadingDocuments).toBe(false));
    await act(async () => { await result.current.openSavedDocument('doc-1'); });
    await waitFor(() => expect(result.current.isLoadingVersions).toBe(false));
    const pendingVersions = deferred<SavedDocumentVersionSummary[]>();
    api.listDocumentVersions.mockReturnValueOnce(pendingVersions.promise);
    let reopened!: Promise<unknown>;
    act(() => { reopened = result.current.openSavedDocument('doc-1').catch((error: unknown) => error); });
    await waitFor(() => expect(api.listDocumentVersions).toHaveBeenCalledTimes(2));
    await act(async () => { await result.current.openSavedDocument('doc-2'); });
    let response: unknown;
    await act(async () => { pendingVersions.resolve(EXISTING_VERSIONS); response = await reopened; });
    expect(response).toBeInstanceOf(DOMException);
    expect(response).toMatchObject({ name: 'AbortError' });
    expect(result.current.currentDocumentId).toBe('doc-2');
  });

  it('does not update B name or revision when a pending restore of A completes', async () => {
    const other = { ...EXISTING_DOCUMENT, id: 'doc-2', name: 'Other.docx', revision: 8 };
    api.listDocuments.mockResolvedValue([EXISTING_DOCUMENT, other]);
    api.readDocumentContent.mockResolvedValue(new Uint8Array([2]).buffer);
    const oldBytes = deferred<ArrayBuffer>();
    api.readDocumentVersionContent.mockReturnValueOnce(oldBytes.promise);
    api.saveDocument.mockResolvedValue({ ...EXISTING_DOCUMENT, name: 'Restored A.docx', revision: 2 });
    const { result } = renderHook(() => useDocumentLibrary({ initialDocumentName: 'Draft.docx', api }));
    await waitFor(() => expect(result.current.isLoadingDocuments).toBe(false));
    await act(async () => { await result.current.openSavedDocument('doc-1'); });
    let restore!: ReturnType<typeof result.current.restoreDocumentVersion>;
    act(() => { restore = result.current.restoreDocumentVersion('doc-1', 'ver-1'); });
    await act(async () => { await result.current.openSavedDocument('doc-2'); });
    await act(async () => { oldBytes.resolve(new Uint8Array([1]).buffer); await restore; });
    expect(result.current.currentDocumentId).toBe('doc-2');
    expect(result.current.documentName).toBe('Other.docx');
    api.saveDocument.mockResolvedValue({ ...other, revision: 9 });
    await act(async () => { await result.current.saveCurrentDocument(new Uint8Array([3]).buffer); });
    expect(api.saveDocument).toHaveBeenLastCalledWith({ id: 'doc-2', name: 'Other.docx', revision: 8, buffer: new Uint8Array([3]).buffer });
  });

  it.each(['success', 'failure'] as const)('ignores a stale version %s after selecting B', async (outcome) => {
    const pending = deferred<SavedDocumentVersionSummary[]>();
    const versionsB = [{ ...EXISTING_VERSIONS[0]!, id: 'ver-b', documentId: 'doc-2' }];
    api.listDocumentVersions.mockImplementation((id) => id === 'doc-1' ? pending.promise : Promise.resolve(versionsB));
    const { result } = renderHook(() => useDocumentLibrary({ initialDocumentName: 'Draft.docx', api }));
    act(() => { result.current.setCurrentDraft({ name: 'A.docx', documentId: 'doc-1' }); });
    await waitFor(() => expect(api.listDocumentVersions).toHaveBeenCalledWith('doc-1'));
    act(() => { result.current.setCurrentDraft({ name: 'B.docx', documentId: 'doc-2' }); });
    await waitFor(() => expect(result.current.currentDocumentVersions).toEqual(versionsB));
    await act(async () => {
      if (outcome === 'success') pending.resolve(EXISTING_VERSIONS);
      else pending.reject(new Error('A versions failed'));
      await pending.promise.catch(() => undefined);
    });
    expect(result.current.currentDocumentVersions).toEqual(versionsB);
    expect(result.current.versionError).toBeNull();
    expect(result.current.isLoadingVersions).toBe(false);
  });

  it.each(['success', 'failure'] as const)('refreshes versions after a committed save without waiting for the library (%s)', async (outcome) => {
    const saved = { ...EXISTING_DOCUMENT, revision: 2, versionCount: 2 };
    const versions = [{ ...EXISTING_VERSIONS[0]!, id: 'ver-2' }, ...EXISTING_VERSIONS];
    api.readDocumentContent.mockResolvedValue(new Uint8Array([1]).buffer);
    api.saveDocument.mockResolvedValue(saved);
    const { result } = renderHook(() => useDocumentLibrary({ initialDocumentName: 'Draft.docx', api }));
    await waitFor(() => expect(result.current.isLoadingDocuments).toBe(false));
    await act(async () => { await result.current.openSavedDocument('doc-1'); });
    await waitFor(() => expect(result.current.isLoadingVersions).toBe(false));
    const pendingLibrary = deferred<SavedDocumentSummary[]>();
    api.listDocuments.mockReturnValueOnce(pendingLibrary.promise);
    if (outcome === 'success') api.listDocumentVersions.mockResolvedValueOnce(versions);
    else api.listDocumentVersions.mockRejectedValueOnce(new Error('Versions unavailable'));
    let save!: Promise<SavedDocumentSummary>;
    act(() => { save = result.current.saveCurrentDocument(new Uint8Array([2]).buffer); });
    try {
      await waitFor(() => {
        if (outcome === 'success') expect(result.current.currentDocumentVersions).toEqual(versions);
        else expect(result.current.versionError).toBe('Versions unavailable');
      });
      expect(result.current.isSaving).toBe(true);
      expect(result.current.isLoadingDocuments).toBe(true);
      expect(result.current.currentDocumentId).toBe('doc-1');
      await expect(result.current.saveCurrentDocument(new Uint8Array([3]).buffer)).rejects.toThrow('A save is already in progress.');
      expect(api.saveDocument).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => { pendingLibrary.resolve([saved]); await save; });
    }
    await expect(save).resolves.toEqual(saved);
    expect(result.current.savedDocuments).toEqual([saved]);
    expect(result.current.isSaving).toBe(false);
    expect(result.current.libraryError).toBeNull();
  });

  it('loads missing document metadata while content is still pending without selecting early', async () => {
    api.listDocuments.mockResolvedValueOnce([]);
    const pendingContent = deferred<ArrayBuffer>();
    const buffer = new Uint8Array([7, 8]).buffer;
    api.readDocumentContent.mockReturnValueOnce(pendingContent.promise);
    const { result } = renderHook(() => useDocumentLibrary({ initialDocumentName: 'Draft.docx', api }));
    await waitFor(() => expect(result.current.isLoadingDocuments).toBe(false));
    let open!: ReturnType<typeof result.current.openSavedDocument>;
    act(() => { open = result.current.openSavedDocument('doc-1'); });
    try {
      await waitFor(() => expect(result.current.savedDocuments).toEqual([EXISTING_DOCUMENT]));
      expect(result.current.currentDocumentId).toBeNull();
      expect(result.current.documentName).toBe('Draft.docx');
    } finally {
      await act(async () => { pendingContent.resolve(buffer); await open; });
    }
    await expect(open).resolves.toEqual({ id: 'doc-1', name: 'Proposal.docx', buffer });
    expect(result.current.currentDocumentId).toBe('doc-1');
    expect(result.current.documentName).toBe('Proposal.docx');
    expect(api.readDocumentContent).toHaveBeenCalledWith('doc-1', { markOpened: true });
  });

  it('returns a committed create even when the subsequent library refresh fails', async () => {
    const created = { ...EXISTING_DOCUMENT, id: 'created', name: 'Draft.docx', revision: 1 };
    api.saveDocument.mockResolvedValue(created);
    const { result } = renderHook(() => useDocumentLibrary({ initialDocumentName: 'Draft.docx', api }));
    await waitFor(() => expect(result.current.isLoadingDocuments).toBe(false));
    api.listDocuments.mockRejectedValue(new Error('List unavailable'));
    await act(async () => { await expect(result.current.saveCurrentDocument(new Uint8Array([1]).buffer)).resolves.toEqual(created); });
    expect(result.current.currentDocumentId).toBe('created');
    expect(result.current.libraryError).toBe('List unavailable');
    expect(result.current.isSaving).toBe(false);
    api.listDocuments.mockResolvedValue([created]);
    await act(async () => { await result.current.saveCurrentDocument(new Uint8Array([2]).buffer); });
    expect(api.saveDocument).toHaveBeenLastCalledWith({ id: 'created', name: 'Draft.docx', revision: 1, buffer: new Uint8Array([2]).buffer });
  });

  it('stops after one conflict retry and preserves the active document on failure', async () => {
    api.listDocuments.mockResolvedValue([{ ...EXISTING_DOCUMENT, revision: 3 }]);
    api.saveDocument.mockRejectedValue(Object.assign(new Error('Changed again'), { status: 409 }));
    const { result } = renderHook(() => useDocumentLibrary({ initialDocumentName: 'Draft.docx', api }));
    await waitFor(() => expect(result.current.isLoadingDocuments).toBe(false));
    act(() => { result.current.setCurrentDraft({ name: 'Proposal.docx', documentId: 'doc-1' }); });
    await act(async () => { await expect(result.current.saveCurrentDocument(new Uint8Array([1]).buffer)).rejects.toThrow('Changed again'); });
    expect(api.saveDocument).toHaveBeenCalledTimes(2);
    expect(result.current.currentDocumentId).toBe('doc-1');
    expect(result.current.libraryError).toBe('Changed again');
    expect(result.current.isSaving).toBe(false);
  });

  it('loads saved documents on mount', async () => {
    const { result } = renderHook(() =>
      useDocumentLibrary({ initialDocumentName: 'Built-in sample', api }),
    );

    await waitFor(() => {
      expect(result.current.savedDocuments).toEqual([EXISTING_DOCUMENT]);
    });

    expect(result.current.documentName).toBe('Built-in sample');
    expect(result.current.currentDocumentId).toBeNull();
  });

  it('retries against the current revision when another client saved first', async () => {
    const conflict = Object.assign(
      new Error('Document was changed by another client. Reload before saving again.'),
      { status: 409 },
    );
    api.readDocumentContent.mockResolvedValue(new ArrayBuffer(8));
    api.saveDocument
      .mockRejectedValueOnce(conflict)
      .mockResolvedValueOnce({ ...EXISTING_DOCUMENT, revision: 4 });
    // The other client's save bumped the stored revision to 4.
    api.listDocuments.mockResolvedValue([{ ...EXISTING_DOCUMENT, revision: 4 }]);

    const { result } = renderHook(() =>
      useDocumentLibrary({ initialDocumentName: 'Proposal.docx', api }),
    );
    await waitFor(() => {
      expect(result.current.savedDocuments).toEqual([{ ...EXISTING_DOCUMENT, revision: 4 }]);
    });

    await act(async () => {
      await result.current.openSavedDocument('doc-1');
    });
    await act(async () => {
      await result.current.saveCurrentDocument(new ArrayBuffer(8));
    });

    expect(api.saveDocument).toHaveBeenCalledTimes(2);
    // The retry must carry the revision the server actually holds, not the
    // stale one that just conflicted, or it would conflict again.
    expect(api.saveDocument.mock.calls[1]?.[0]).toMatchObject({ id: 'doc-1', revision: 4 });
    expect(result.current.libraryError).toBeNull();
  });

  it('surfaces a non-conflict save failure without retrying', async () => {
    api.readDocumentContent.mockResolvedValue(new ArrayBuffer(8));
    api.saveDocument.mockRejectedValue(new Error('Quota exceeded.'));

    const { result } = renderHook(() =>
      useDocumentLibrary({ initialDocumentName: 'Proposal.docx', api }),
    );
    await waitFor(() => {
      expect(result.current.savedDocuments).toEqual([EXISTING_DOCUMENT]);
    });

    await act(async () => {
      await result.current.openSavedDocument('doc-1');
    });

    await act(async () => {
      await expect(result.current.saveCurrentDocument(new ArrayBuffer(8))).rejects.toThrow(
        'Quota exceeded.',
      );
    });

    expect(api.saveDocument).toHaveBeenCalledTimes(1);
    expect(result.current.libraryError).toBe('Quota exceeded.');
  });

  it('rejects a save that starts while another save is in flight', async () => {
    const createdDocument: SavedDocumentSummary = {
      id: 'doc-2',
      name: 'Draft.docx',
      createdAt: '2026-05-25T05:23:00.000Z',
      updatedAt: '2026-05-25T05:23:00.000Z',
      sizeInBytes: 4,
      lastOpenedAt: null,
      versionCount: 1,
      deletedAt: null,
    };

    let resolveSave!: (document: SavedDocumentSummary) => void;
    api.saveDocument.mockImplementation(
      () =>
        new Promise<SavedDocumentSummary>((resolve) => {
          resolveSave = resolve;
        }),
    );
    api.listDocuments.mockResolvedValue([createdDocument]);
    api.listDocumentVersions.mockResolvedValue(EXISTING_VERSIONS);

    const { result } = renderHook(() =>
      useDocumentLibrary({ initialDocumentName: 'Draft.docx', api }),
    );
    await waitFor(() => {
      expect(result.current.savedDocuments).toEqual([createdDocument]);
    });

    const buffer = new Uint8Array([1, 2, 3, 4]).buffer;
    let firstSave!: Promise<SavedDocumentSummary>;
    act(() => {
      firstSave = result.current.saveCurrentDocument(buffer);
    });

    let secondSaveError: unknown;
    await act(async () => {
      try {
        await result.current.saveCurrentDocument(buffer);
      } catch (error) {
        secondSaveError = error;
      }
    });

    expect(secondSaveError).toBeInstanceOf(Error);
    expect((secondSaveError as Error).message).toBe('A save is already in progress.');
    expect(api.saveDocument).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveSave(createdDocument);
      await firstSave;
    });
  });

  it('confirms deletion with true and resets the current document state', async () => {
    api.deleteDocument.mockResolvedValue(undefined);
    api.listDocuments.mockResolvedValue([]);

    const { result } = renderHook(() =>
      useDocumentLibrary({ initialDocumentName: 'Proposal.docx', api }),
    );
    await waitFor(() => {
      expect(result.current.savedDocuments).toEqual([]);
    });

    act(() => {
      result.current.setCurrentDraft({ name: 'Proposal.docx', documentId: 'doc-1' });
    });

    let deleted: boolean | undefined;
    await act(async () => {
      deleted = await result.current.deleteSavedDocument('doc-1');
    });

    expect(deleted).toBe(true);
    await waitFor(() => {
      expect(result.current.currentDocumentId).toBeNull();
      expect(result.current.currentDocumentVersions).toEqual([]);
    });
  });

  it('rethrows deletion failures so callers can react to them', async () => {
    api.deleteDocument.mockRejectedValue(new Error('Document not found.'));

    const { result } = renderHook(() =>
      useDocumentLibrary({ initialDocumentName: 'Built-in sample', api }),
    );
    await waitFor(() => {
      expect(result.current.savedDocuments).toEqual([EXISTING_DOCUMENT]);
    });

    let deleteError: unknown;
    await act(async () => {
      try {
        await result.current.deleteSavedDocument('doc-1');
      } catch (error) {
        deleteError = error;
      }
    });

    expect(deleteError).toBeInstanceOf(Error);
    expect((deleteError as Error).message).toBe('Document not found.');
  });

  it('saves the current draft and reopens an existing document with versions', async () => {
    const createdDocument: SavedDocumentSummary = {
      id: 'doc-2',
      name: 'Local Draft.docx',
      createdAt: '2026-05-25T05:23:00.000Z',
      updatedAt: '2026-05-25T05:23:00.000Z',
      sizeInBytes: 4,
      lastOpenedAt: null,
      versionCount: 1,
      deletedAt: null,
    };
    const createdVersions: SavedDocumentVersionSummary[] = [
      {
        id: 'ver-2',
        documentId: 'doc-2',
        name: 'Local Draft.docx',
        createdAt: '2026-05-25T05:23:00.000Z',
        sizeInBytes: 4,
      },
    ];

    api.saveDocument.mockResolvedValue(createdDocument);
    api.listDocuments
      .mockResolvedValueOnce([EXISTING_DOCUMENT])
      .mockResolvedValueOnce([createdDocument, EXISTING_DOCUMENT]);
    api.listDocumentVersions.mockImplementation(async (documentId: string) =>
      documentId === 'doc-2' ? createdVersions : EXISTING_VERSIONS,
    );
    api.readDocumentContent.mockResolvedValue(new Uint8Array([9, 8, 7]).buffer);

    const { result } = renderHook(() =>
      useDocumentLibrary({ initialDocumentName: 'Built-in sample', api }),
    );

    await waitFor(() => {
      expect(result.current.savedDocuments).toEqual([EXISTING_DOCUMENT]);
    });

    act(() => {
      result.current.setCurrentDraft({ name: 'Local Draft.docx', documentId: null });
    });
    expect(result.current.documentName).toBe('Local Draft.docx');

    let saved: SavedDocumentSummary;
    await act(async () => {
      saved = await result.current.saveCurrentDocument(new Uint8Array([1, 2, 3, 4]).buffer);
    });

    expect(saved!).toEqual(createdDocument);
    expect(api.saveDocument).toHaveBeenCalledWith({
      name: 'Local Draft.docx',
      buffer: new Uint8Array([1, 2, 3, 4]).buffer,
    });
    await waitFor(() => {
      expect(result.current.currentDocumentId).toBe('doc-2');
      expect(result.current.documentName).toBe('Local Draft.docx');
      expect(result.current.currentDocumentVersions).toEqual(createdVersions);
    });

    api.listDocuments.mockResolvedValue([EXISTING_DOCUMENT]);
    api.listDocumentVersions.mockImplementation(async () => EXISTING_VERSIONS);

    let opened: Awaited<ReturnType<typeof result.current.openSavedDocument>>;
    await act(async () => {
      opened = await result.current.openSavedDocument('doc-1');
    });

    expect(api.readDocumentContent).toHaveBeenCalledWith('doc-1', { markOpened: true });
    expect(opened!).toEqual({
      id: 'doc-1',
      name: 'Proposal.docx',
      buffer: new Uint8Array([9, 8, 7]).buffer,
    });
    expect(result.current.currentDocumentId).toBe('doc-1');
    expect(result.current.documentName).toBe('Proposal.docx');
    expect(result.current.currentDocumentVersions).toEqual(EXISTING_VERSIONS);
  });

  it('refreshes versions when the already-open document is reopened', async () => {
    const refreshedVersions: SavedDocumentVersionSummary[] = [
      {
        id: 'ver-2',
        documentId: 'doc-1',
        name: 'Proposal.docx',
        createdAt: '2026-05-25T05:40:00.000Z',
        sizeInBytes: 2048,
      },
      ...EXISTING_VERSIONS,
    ];

    api.readDocumentContent.mockResolvedValue(new Uint8Array([9, 8, 7]).buffer);
    api.listDocumentVersions
      .mockResolvedValueOnce(EXISTING_VERSIONS)
      .mockResolvedValueOnce(refreshedVersions);

    const { result } = renderHook(() =>
      useDocumentLibrary({ initialDocumentName: 'Built-in sample', api }),
    );
    await waitFor(() => {
      expect(result.current.savedDocuments).toEqual([EXISTING_DOCUMENT]);
    });

    await act(async () => {
      await result.current.openSavedDocument('doc-1');
    });
    await waitFor(() => {
      expect(result.current.currentDocumentVersions).toEqual(EXISTING_VERSIONS);
    });

    // Reopening the same document must not skip the version refresh even
    // though currentDocumentId does not change (React state bail-out).
    await act(async () => {
      await result.current.openSavedDocument('doc-1');
    });

    expect(api.listDocumentVersions).toHaveBeenCalledTimes(2);
    expect(result.current.currentDocumentVersions).toEqual(refreshedVersions);
  });

  it('renames, duplicates, restores versions, and deletes saved documents', async () => {
    const renamedDocument: SavedDocumentSummary = {
      ...EXISTING_DOCUMENT,
      name: 'Proposal Renamed.docx',
      updatedAt: '2026-05-25T05:30:00.000Z',
    };
    const duplicatedDocument: SavedDocumentSummary = {
      id: 'doc-2',
      name: 'Proposal Copy.docx',
      createdAt: '2026-05-25T05:31:00.000Z',
      updatedAt: '2026-05-25T05:31:00.000Z',
      sizeInBytes: 1024,
      lastOpenedAt: null,
      versionCount: 1,
      deletedAt: null,
    };
    const restoredDocument: SavedDocumentSummary = {
      ...renamedDocument,
      updatedAt: '2026-05-25T05:32:00.000Z',
      versionCount: 2,
    };
    const restoredVersions: SavedDocumentVersionSummary[] = [
      {
        id: 'ver-2',
        documentId: 'doc-1',
        name: 'Proposal Renamed.docx',
        createdAt: '2026-05-25T05:32:00.000Z',
        sizeInBytes: 1024,
      },
      ...EXISTING_VERSIONS,
    ];

    api.renameDocument.mockResolvedValue(renamedDocument);
    api.readDocumentContent.mockResolvedValue(new Uint8Array([9, 8, 7]).buffer);
    api.saveDocument.mockResolvedValue(restoredDocument);
    api.readDocumentVersionContent.mockResolvedValue(new Uint8Array([5, 5, 5]).buffer);
    api.deleteDocument.mockResolvedValue(undefined);
    api.duplicateDocument.mockResolvedValue(duplicatedDocument);
    api.listDocuments
      .mockResolvedValueOnce([EXISTING_DOCUMENT])
      .mockResolvedValueOnce([renamedDocument])
      .mockResolvedValueOnce([duplicatedDocument, renamedDocument])
      .mockResolvedValueOnce([restoredDocument, duplicatedDocument])
      .mockResolvedValueOnce([]);
    api.listDocumentVersions.mockImplementation(async () => EXISTING_VERSIONS);

    const { result } = renderHook(() =>
      useDocumentLibrary({ initialDocumentName: 'Proposal.docx', api }),
    );

    await waitFor(() => {
      expect(result.current.savedDocuments).toEqual([EXISTING_DOCUMENT]);
    });

    act(() => {
      result.current.setCurrentDraft({ name: 'Proposal.docx', documentId: 'doc-1' });
    });

    await act(async () => {
      await result.current.refreshVersions('doc-1');
    });

    let renamed: SavedDocumentSummary;
    await act(async () => {
      renamed = await result.current.renameSavedDocument('doc-1', 'Proposal Renamed.docx');
    });

    expect(renamed!).toEqual(renamedDocument);
    expect(result.current.documentName).toBe('Proposal Renamed.docx');

    let duplicated: SavedDocumentSummary;
    await act(async () => {
      duplicated = await result.current.duplicateSavedDocument('doc-1');
    });

    expect(duplicated!).toEqual(duplicatedDocument);
    expect(api.duplicateDocument).toHaveBeenCalledWith('doc-1');

    let restored: Awaited<ReturnType<typeof result.current.restoreDocumentVersion>>;
    await act(async () => {
      restored = await result.current.restoreDocumentVersion('doc-1', 'ver-1');
    });

    expect(api.readDocumentVersionContent).toHaveBeenCalledWith('doc-1', 'ver-1');
    expect(restored!).toEqual({
      document: restoredDocument,
      buffer: new Uint8Array([5, 5, 5]).buffer,
    });
    api.listDocumentVersions.mockImplementation(async () => restoredVersions);
    await act(async () => {
      await result.current.refreshVersions('doc-1');
    });
    expect(result.current.currentDocumentVersions).toEqual(restoredVersions);

    await act(async () => {
      await result.current.deleteSavedDocument('doc-1');
    });

    expect(api.deleteDocument).toHaveBeenCalledWith('doc-1');
    expect(result.current.currentDocumentId).toBeNull();
  });
});

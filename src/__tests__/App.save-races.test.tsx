import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import App from '../App';
import * as api from '../lib/documentApi';
import { clearRecoverySnapshot, listRecoverySnapshots, saveRecoverySnapshot } from '../lib/recoveryStore';
import { useAppStore } from '../store/appStore';
import { mockState } from '../test/editorMock';

// Keep App, library, recovery storage and UI real; control only SDK export
// and the external API. Native SDK/persistence witnesses belong to Task 5.
vi.mock('@eigenpal/docx-editor-react', async () => {
  const editor = await import('../test/editorMock');
  return { DocxEditor: editor.DocxEditor, createEmptyDocument: editor.createEmptyDocument };
});
vi.mock('../lib/documentApi', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/documentApi')>(),
  listDocuments: vi.fn(), listDocumentVersions: vi.fn(),
  readDocumentContent: vi.fn(), saveDocument: vi.fn(),
}));
vi.mock('../hooks/useApiStatus', () => ({ useApiStatus: () => ({ status: 'connected' }) }));
vi.mock('../demoDocument', () => ({ createDemoDocument: () => ({ type: 'demo-document' }) }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const DOCUMENT_A: api.SavedDocumentSummary = {
  id: 'doc-a', name: 'A.docx', revision: 1, sizeInBytes: 1,
  createdAt: '2026-10-04T00:00:00.000Z', updatedAt: '2026-10-04T00:00:00.000Z',
  lastOpenedAt: null, versionCount: 1, deletedAt: null,
};
const DOCUMENT_B = { ...DOCUMENT_A, id: 'doc-b', name: 'B.docx' };
const BUFFER_A = new Uint8Array([1]).buffer;
const BUFFER_B = new Uint8Array([2]).buffer;

async function startDocument(strict = false) {
  window.history.replaceState(null, '', '/app?source=saved&documentId=doc-a');
  const view = render(strict ? <StrictMode><App /></StrictMode> : <App />);
  await waitFor(() => expect(screen.getByRole('textbox', { name: /document name/i })).toHaveValue('A.docx'));
  return view;
}

function edit(buffer: ArrayBuffer) {
  mockState.editorSave.mockResolvedValue(buffer);
  fireEvent.click(screen.getByRole('button', { name: 'Simulate content change' }));
}

async function checkpoint(buffer: ArrayBuffer) {
  await act(async () => { window.dispatchEvent(new Event('pagehide')); });
  await waitFor(async () => {
    expect((await listRecoverySnapshots()).some((snapshot) =>
      new Uint8Array(snapshot.buffer)[0] === new Uint8Array(buffer)[0])).toBe(true);
  });
}

describe('App save ordering with real library and recovery', () => {
  beforeEach(async () => {
    await clearRecoverySnapshot();
    window.localStorage.setItem('docxcraft:onboarded', 'done');
    window.history.replaceState(null, '', '/app?source=sample');
    useAppStore.setState({ showInfo: false, showSidebar: false });
    vi.mocked(api.listDocuments).mockResolvedValue([DOCUMENT_A, DOCUMENT_B]);
    vi.mocked(api.listDocumentVersions).mockResolvedValue([]);
    vi.mocked(api.readDocumentContent).mockImplementation(async (id) => id === 'doc-a' ? BUFFER_A : BUFFER_B);
    vi.mocked(api.saveDocument).mockReset();
    mockState.editorSave.mockReset();
    mockState.docxEditorRenderLog.length = 0;
  });
  afterEach(() => { vi.restoreAllMocks(); });


  it.each(['save', 'save-as'] as const)('keeps edits B dirty and recoverable when %s of bytes A finishes', async (mode) => {
    const pending = deferred<api.SavedDocumentSummary>();
    vi.mocked(api.saveDocument).mockReturnValueOnce(pending.promise).mockResolvedValue({ ...DOCUMENT_A, revision: 3 });
    await startDocument();
    edit(BUFFER_A);
    fireEvent.keyDown(window, { key: 's', ctrlKey: true, shiftKey: mode === 'save-as' });
    await waitFor(() => expect(api.saveDocument).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.saveDocument).mock.calls[0]?.[0].buffer).toEqual(BUFFER_A);
    edit(BUFFER_B);
    await checkpoint(BUFFER_B);
    await act(async () => { pending.resolve({ ...DOCUMENT_A, revision: 2 }); await pending.promise; });
    await waitFor(() => expect(screen.getByRole('button', { name: /^save$/i })).toBeEnabled());
    expect(screen.getByText('Edited')).toBeInTheDocument();
    expect((await listRecoverySnapshots())[0]?.buffer).toEqual(BUFFER_B);
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await waitFor(() => expect(api.saveDocument).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.saveDocument).mock.calls[1]?.[0].buffer).toEqual(BUFFER_B);
    await waitFor(() => expect(screen.queryByText('Edited')).not.toBeInTheDocument());
  });

  it('retains a name edited while saving and uses it on the next save', async () => {
    const pending = deferred<api.SavedDocumentSummary>();
    vi.mocked(api.saveDocument).mockReturnValueOnce(pending.promise).mockResolvedValue({ ...DOCUMENT_A, name: 'New name.docx', revision: 3 });
    await startDocument();
    edit(BUFFER_A);
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await waitFor(() => expect(api.saveDocument).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByRole('textbox', { name: /document name/i }), { target: { value: 'New name.docx' } });
    await act(async () => { pending.resolve({ ...DOCUMENT_A, revision: 2 }); await pending.promise; });
    await waitFor(() => expect(screen.getByRole('button', { name: /^save$/i })).toBeEnabled());
    expect(screen.getByRole('textbox', { name: /document name/i })).toHaveValue('New name.docx');
    expect(screen.getByText('Edited')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await waitFor(() => expect(api.saveDocument).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.saveDocument).mock.calls[1]?.[0].name).toBe('New name.docx');
  });

  it('keeps the first edit recoverable immediately after loading a document', async () => {
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    window.history.replaceState(null, '', '/app?source=saved&documentId=doc-a');
    render(<App />);
    await waitFor(() => expect(screen.getByRole('textbox', { name: /document name/i })).toHaveValue('A.docx'));
    edit(BUFFER_B);
    expect(screen.getByText('Edited')).toBeInTheDocument();
    await checkpoint(BUFFER_B);
    expect((await listRecoverySnapshots()).find((snapshot) => snapshot.documentId === 'doc-a')?.buffer).toEqual(BUFFER_B);
  });

  it('does not replace live sample edits with the older bytes from its first save', async () => {
    const pending = deferred<api.SavedDocumentSummary>();
    vi.mocked(api.saveDocument).mockReturnValueOnce(pending.promise).mockResolvedValue({ ...DOCUMENT_A, revision: 2 });
    render(<App />);
    edit(BUFFER_A);
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await waitFor(() => expect(api.saveDocument).toHaveBeenCalledTimes(1));
    edit(BUFFER_B);
    await checkpoint(BUFFER_B);
    await act(async () => { pending.resolve(DOCUMENT_A); await pending.promise; });
    await waitFor(() => expect(screen.getByRole('button', { name: /^save$/i })).toBeEnabled());
    expect(screen.getByText('Edited')).toBeInTheDocument();
    expect(mockState.docxEditorRenderLog.at(-1)?.documentBuffer).toBeUndefined();
    expect(useAppStore.getState().openDocument?.documentId).toBe('doc-a');
    expect((await listRecoverySnapshots())[0]?.buffer).toEqual(BUFFER_B);
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await waitFor(() => expect(api.saveDocument).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.saveDocument).mock.calls[1]?.[0]).toMatchObject({ id: 'doc-a', buffer: BUFFER_B });
  });

  it('does not write an export from A after B has become active', async () => {
    const pending = deferred<ArrayBuffer>();
    await startDocument();
    edit(BUFFER_A);
    mockState.editorSave.mockReturnValue(pending.promise);
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const user = userEvent.setup();
    await user.keyboard('{Control>}p{/Control}');
    await user.click(await screen.findByRole('option', { name: /B\.docx/ }));
    await waitFor(() => expect(useAppStore.getState().openDocument?.documentId).toBe('doc-b'));
    await act(async () => { pending.resolve(BUFFER_A); await pending.promise; });
    expect(api.saveDocument).not.toHaveBeenCalled();
    expect(mockState.docxEditorRenderLog.at(-1)?.documentBuffer).toEqual(BUFFER_B);
  });

  it.each(['save', 'reload', 'sample'] as const)('%s of A does not discard the recovery offer belonging to another document B', async (action) => {
    await saveRecoverySnapshot({ sourceKind: 'saved-document', documentId: 'doc-b', documentName: 'B.docx', activeParaId: null, savedAt: '2026-10-04T00:00:00.000Z', buffer: BUFFER_B });
    vi.mocked(api.saveDocument).mockResolvedValue({ ...DOCUMENT_A, revision: 2 });
    await startDocument();
    // A was not edited: the available recovery offer is B, not A's checkpoint.
    mockState.editorSave.mockResolvedValue(BUFFER_A);
    if (action === 'save') {
      fireEvent.keyDown(window, { key: 's', ctrlKey: true });
      await waitFor(() => expect(api.saveDocument).toHaveBeenCalledTimes(1));
    } else {
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: /more actions/i }));
      await user.click(screen.getByRole('menuitem', { name: action === 'reload' ? /reload current/i : /load sample/i }));
      if (action === 'reload') {
        await waitFor(() => expect(api.readDocumentContent).toHaveBeenCalledTimes(2));
        await screen.findAllByText('Reloaded A.docx from the local library.');
        expect(mockState.docxEditorRenderLog.at(-1)?.documentBuffer).toEqual(BUFFER_A);
      } else {
        await screen.findAllByText('Sample reloaded.');
        expect(screen.getByRole('textbox', { name: /document name/i })).not.toHaveValue('A.docx');
      }
      await act(async () => {});
    }
    await waitFor(() => expect(screen.getByRole('button', { name: /^save$/i })).toBeEnabled());
    expect((await listRecoverySnapshots()).find((snapshot) => snapshot.documentId === 'doc-b')?.buffer).toEqual(BUFFER_B);
  });

  it('does not clear recovery from a new mount when an unmounted save completes', async () => {
    const pending = deferred<api.SavedDocumentSummary>();
    vi.mocked(api.saveDocument).mockReturnValue(pending.promise);
    const first = await startDocument(true);
    edit(BUFFER_A);
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await waitFor(() => expect(api.saveDocument).toHaveBeenCalledTimes(1));
    first.unmount();
    await startDocument();
    edit(BUFFER_B);
    await checkpoint(BUFFER_B);
    await act(async () => { pending.resolve({ ...DOCUMENT_A, revision: 2 }); await pending.promise; });
    expect((await listRecoverySnapshots())[0]?.buffer).toEqual(BUFFER_B);
    expect(screen.getByText('Edited')).toBeInTheDocument();
  });

  it('does not clear recovery or change the editor when save A finishes after opening B', async () => {
    const pending = deferred<api.SavedDocumentSummary>();
    vi.mocked(api.saveDocument).mockReturnValue(pending.promise);
    await startDocument();
    edit(BUFFER_A);
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await waitFor(() => expect(api.saveDocument).toHaveBeenCalledTimes(1));
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const user = userEvent.setup();
    await user.keyboard('{Control>}p{/Control}');
    await user.click(await screen.findByRole('option', { name: /B\.docx/ }));
    await waitFor(() => expect(screen.getByRole('textbox', { name: /document name/i })).toHaveValue('B.docx'));
    edit(BUFFER_B);
    await checkpoint(BUFFER_B);
    await act(async () => { pending.resolve({ ...DOCUMENT_A, revision: 2 }); await pending.promise; });
    await waitFor(() => expect(screen.getByRole('button', { name: /^save$/i })).toBeEnabled());
    expect(useAppStore.getState().openDocument?.documentId).toBe('doc-b');
    expect(mockState.docxEditorRenderLog.at(-1)?.documentBuffer).toEqual(BUFFER_B);
    expect(screen.getByText('Edited')).toBeInTheDocument();
    expect((await listRecoverySnapshots()).find((snapshot) => snapshot.documentId === 'doc-b')?.buffer).toEqual(BUFFER_B);
  });

  it('admits only one export and mutation for a double click plus Ctrl+S while exporting', async () => {
    const exported = deferred<ArrayBuffer>();
    vi.mocked(api.saveDocument).mockResolvedValue({ ...DOCUMENT_A, revision: 2 });
    await startDocument();
    edit(BUFFER_A);
    mockState.editorSave.mockReturnValue(exported.promise);
    const save = screen.getByRole('button', { name: /^save$/i });
    fireEvent.click(save);
    fireEvent.click(save);
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    expect(mockState.editorSave).toHaveBeenCalledTimes(1);
    await act(async () => { exported.resolve(BUFFER_A); await exported.promise; });
    await waitFor(() => expect(api.saveDocument).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByText('Edited')).not.toBeInTheDocument());
  });

  it.each(['export', 'write', 'empty', 'null'] as const)('preserves dirty recovery on %s failure and permits retry', async (failure) => {
    await startDocument();
    edit(BUFFER_B);
    await checkpoint(BUFFER_B);
    if (failure === 'export') mockState.editorSave.mockRejectedValueOnce(new Error('SDK export failed'));
    else if (failure === 'write') vi.mocked(api.saveDocument).mockRejectedValueOnce(new Error('Server write failed'));
    else mockState.editorSave.mockResolvedValueOnce(failure === 'empty' ? new ArrayBuffer(0) : null);
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    if (failure !== 'write') {
      await screen.findByText(/did not return a document buffer/i);
      expect(api.saveDocument).not.toHaveBeenCalled();
    } else await screen.findByText('Server write failed');
    expect(screen.getByText('Edited')).toBeInTheDocument();
    expect((await listRecoverySnapshots())[0]?.buffer).toEqual(BUFFER_B);
    vi.mocked(api.saveDocument).mockResolvedValue({ ...DOCUMENT_A, revision: 2 });
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await waitFor(() => expect(screen.queryByText('Edited')).not.toBeInTheDocument());
    expect(vi.mocked(api.saveDocument).mock.calls.at(-1)?.[0].buffer).toEqual(BUFFER_B);
  });

  it('still saves the editor bytes when recovery fallback storage is denied', async () => {
    await startDocument();
    const setItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key === 'docx-editor/recovery-snapshots') throw new DOMException('Storage denied', 'SecurityError');
      setItem.call(this, key, value);
    });
    edit(BUFFER_B);
    await act(async () => { window.dispatchEvent(new Event('pagehide')); });
    expect(await listRecoverySnapshots()).toEqual([]);
    expect(screen.getByText('Edited')).toBeInTheDocument();
    vi.mocked(api.saveDocument).mockResolvedValue({ ...DOCUMENT_A, revision: 2 });
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await waitFor(() => expect(screen.queryByText('Edited')).not.toBeInTheDocument());
    expect(vi.mocked(api.saveDocument).mock.calls[0]?.[0].buffer).toEqual(BUFFER_B);
  });
});

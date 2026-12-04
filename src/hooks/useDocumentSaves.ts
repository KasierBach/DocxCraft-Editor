import { useCallback, useEffect, useRef, type RefObject } from 'react';

import { useTranslation } from '../i18n';
import type { RecoverySnapshot } from '../lib/recoveryStore';
import { useAutosave } from './useAutosave';
import type { useDocumentCommands } from './useDocumentCommands';
import type { useDocumentLibrary } from './useDocumentLibrary';
import type { useToastManager } from './useToastManager';

type UseDocumentSavesOptions = {
  sourceKind: RecoverySnapshot['sourceKind'];
  documentName: string;
  isDirty: boolean;
  isSaving: boolean;
  sourceEpochRef: RefObject<number>;
  editRevisionRef: RefObject<number>;
  getEditorBuffer: () => Promise<ArrayBuffer | null>;
  saveCurrentDocument: ReturnType<typeof useDocumentLibrary>['saveCurrentDocument'];
  runCommand: ReturnType<typeof useDocumentCommands>['runCommand'];
  pushToast: ReturnType<typeof useToastManager>['pushToast'];
  setStatusMessage: (message: string) => void;
  applySavedDocument: (document: { id: string; name: string }, buffer: ArrayBuffer, epoch: number, revision: number) => void;
};

/** Serializes the editor's Save, Save as, and autosave requests. */
export function useDocumentSaves({
  sourceKind,
  documentName,
  isDirty,
  isSaving,
  sourceEpochRef,
  editRevisionRef,
  getEditorBuffer,
  saveCurrentDocument,
  runCommand,
  pushToast,
  setStatusMessage,
  applySavedDocument,
}: UseDocumentSavesOptions) {
  const { t } = useTranslation();
  const savePendingRef = useRef(false);

  // A save request that arrives while another save is in flight must not be
  // dropped: once the flight settles, the newest edits still need their own
  // save. One queued request is honoured after the settle; 'manual' keeps the
  // user's Save feedback and 'autosave' stays quiet.
  const saveTrailingRequestRef = useRef<'manual' | 'autosave' | null>(null);

  const handleSaveDocument = useCallback(async () => {
    if (isSaving || savePendingRef.current) {
      if (saveTrailingRequestRef.current === null || saveTrailingRequestRef.current === 'autosave') {
        saveTrailingRequestRef.current = 'manual';
      }
      return;
    }
    savePendingRef.current = true;
    const sourceEpoch = sourceEpochRef.current;
    const editRevision = editRevisionRef.current;

    try {
      const buffer = await getEditorBuffer();
      if (sourceEpoch !== sourceEpochRef.current) return;
      if (!buffer) {
        setStatusMessage(t('app.saveFailed'));
        pushToast('error', t('app.noBuffer'));
        return;
      }

      const savedDocument = await runCommand('app.commandSave', () => saveCurrentDocument(buffer), {
        successMessage: (result) =>
          sourceKind === 'saved-document'
            ? t('app.savedChanges', { name: result.name })
            : t('app.savedToLibrary', { name: result.name }),
      });
      if (!savedDocument) return;

      applySavedDocument(savedDocument, buffer, sourceEpoch, editRevision);
    } finally {
      savePendingRef.current = false;
    }
  }, [
    applySavedDocument,
    editRevisionRef,
    getEditorBuffer,
    isSaving,
    pushToast,
    runCommand,
    saveCurrentDocument,
    setStatusMessage,
    sourceEpochRef,
    sourceKind,
    t,
  ]);

  /**
   * Quiet autosave: no toast, because it fires every few seconds. Failures are
   * reported through the status bar and the library's error state.
   */
  const handleAutosave = useCallback(async () => {
    if (isSaving || savePendingRef.current) {
      if (saveTrailingRequestRef.current === null) {
        saveTrailingRequestRef.current = 'autosave';
      }
      return;
    }
    savePendingRef.current = true;
    const sourceEpoch = sourceEpochRef.current;
    const editRevision = editRevisionRef.current;

    try {
      const buffer = await getEditorBuffer();
      if (!buffer || sourceEpoch !== sourceEpochRef.current) return;

      const savedDocument = await saveCurrentDocument(buffer);
      applySavedDocument(savedDocument, buffer, sourceEpoch, editRevision);
      if (sourceEpoch === sourceEpochRef.current && editRevision === editRevisionRef.current) {
        setStatusMessage(t('app.savedChanges', { name: savedDocument.name }));
      }
    } catch {
      if (sourceEpoch === sourceEpochRef.current) setStatusMessage(t('app.saveFailed'));
    } finally {
      savePendingRef.current = false;
    }
  }, [applySavedDocument, editRevisionRef, getEditorBuffer, isSaving, saveCurrentDocument, setStatusMessage, sourceEpochRef, t]);

  // Only an already-saved document autosaves: creating a document on the user's
  // behalf from the sample or a local file would be a surprise, so their first
  // save stays explicit and autosave takes over afterwards.
  useAutosave({
    enabled: sourceKind === 'saved-document',
    isDirty,
    save: handleAutosave,
  });

  // Consume one queued save request once the save flight has settled. A clean
  // document means the settled save already persisted this buffer, so running
  // the queued request would only duplicate those bytes. An autosave request
  // belongs to the document that was open when it was queued, so it is dropped
  // if that document is no longer the autosave-enabled saved document.
  useEffect(() => {
    const queuedKind = saveTrailingRequestRef.current;
    if (isSaving || queuedKind === null) return;
    saveTrailingRequestRef.current = null;
    if (!isDirty) return;
    if (queuedKind === 'autosave' && sourceKind !== 'saved-document') return;
    const queuedSave = queuedKind === 'autosave' ? handleAutosave : handleSaveDocument;
    void queuedSave();
  }, [handleAutosave, handleSaveDocument, isDirty, isSaving, sourceKind]);

  const handleSaveAsDocument = useCallback(async () => {
    if (isSaving || savePendingRef.current) return;
    savePendingRef.current = true;
    const sourceEpoch = sourceEpochRef.current;
    const editRevision = editRevisionRef.current;

    try {
      const buffer = await getEditorBuffer();
      if (sourceEpoch !== sourceEpochRef.current) return;
      if (!buffer) {
        setStatusMessage(t('app.saveAsFailed'));
        pushToast('error', t('app.noBuffer'));
        return;
      }

      const savedDocument = await runCommand(
        'app.commandSaveAs',
        () => saveCurrentDocument(buffer, { asNew: true, name: documentName }),
        { successMessage: (result) => t('app.savedAsNew', { name: result.name }) },
      );
      if (!savedDocument) return;

      applySavedDocument(savedDocument, buffer, sourceEpoch, editRevision);
    } finally {
      savePendingRef.current = false;
    }
  }, [
    applySavedDocument,
    documentName,
    editRevisionRef,
    getEditorBuffer,
    isSaving,
    pushToast,
    runCommand,
    saveCurrentDocument,
    setStatusMessage,
    sourceEpochRef,
    t,
  ]);

  return { handleSaveDocument, handleSaveAsDocument };
}

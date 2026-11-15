import { startTransition, useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { DocxEditor, type DocxEditorRef } from '@eigenpal/docx-editor-react';
import type { Document } from '@eigenpal/docx-editor-core';
import type { SelectionState } from '@eigenpal/docx-editor-core/prosemirror';

import { Header } from './components/layout/Header';
import { RightSidebar } from './components/layout/RightSidebar';
import { Sidebar } from './components/layout/Sidebar';
import { EditorStatusBar } from './components/layout/EditorStatusBar';
import { CommandPalette } from './components/ui/CommandPalette';
import { ShortcutHelpModal } from './components/ui/ShortcutHelpModal';
import { ToastViewport } from './components/ToastViewport';
import { FirstRunOnboarding } from './features/landing/FirstRunOnboarding';
import { GuestBanner } from './features/auth/GuestBanner';
import { AiPanel } from './features/ai/AiPanel';
import { logout } from './lib/documentApi';
import { useAuthGate } from './features/auth/AuthGateContext';
import { createDemoDocument } from './demoDocument';
import { useAnchors } from './hooks/useAnchors';
import { useApiStatus } from './hooks/useApiStatus';
import { useAutosave } from './hooks/useAutosave';
import { useDocumentCommands } from './hooks/useDocumentCommands';
import { useTheme } from './hooks/useTheme';
import { useDocumentLibrary } from './hooks/useDocumentLibrary';
import { useKeyboardShortcuts } from './hooks/useKeyboardShortcuts';
import { useRecoveryDraft } from './hooks/useRecoveryDraft';
import { useToastManager } from './hooks/useToastManager';
import { useTranslation } from './i18n';
import { editorVi } from './i18n/editor/vi';
import { collectAnchorTargets, type AnchorTarget, type PageContent } from './lib/anchors';
import { buildDeepLinkSearch, readDeepLink } from './lib/deepLink';
import { resetAppStore, useAppStore } from './store/appStore';
import { downloadBufferAsDocx } from './lib/download';
import { convertToMarkdown, downloadMarkdown } from './lib/exportUtils';
import { COMPACT_LAYOUT_MEDIA_QUERY } from './lib/layoutConstants';
import { flashParagraphHighlight } from './lib/flashHighlight';
import { scanForMedia, type MediaItem } from './lib/mediaScanner';
import type { RecoverySnapshot } from './lib/recoveryStore';
import { resolveActiveAnchorId } from './lib/resolveActiveAnchor';
import './styles/components/modals.css';
import './styles/components/command-palette.css';
import './styles/components/ai-panel.css';
import './styles/layout/status-bar.css';
import './styles/layout/breadcrumbs.css';

type EditorSource =
  | { kind: 'sample'; name: string; document: Document }
  | { kind: 'local-file'; name: string; buffer: ArrayBuffer }
  | { kind: 'saved-document'; name: string; documentId: string; buffer: ArrayBuffer };

type ShortcutSpec = {
  id: string;
  key: string;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  descriptionKey: string;
};

// Single source of truth for shortcut bindings and the help modal: handlers
// are attached by id in the component, so the two can never drift apart.
const SHORTCUT_SPECS = [
  { id: 'save', key: 's', ctrlKey: true, descriptionKey: 'app.shortcutSave' },
  { id: 'open', key: 'o', ctrlKey: true, descriptionKey: 'app.shortcutOpen' },
  { id: 'save-as', key: 's', ctrlKey: true, shiftKey: true, descriptionKey: 'app.shortcutSaveAs' },
  { id: 'help', key: '/', ctrlKey: true, descriptionKey: 'app.shortcutHelp' },
  { id: 'outline', key: '\\', ctrlKey: true, descriptionKey: 'app.shortcutOutline' },
  { id: 'details', key: 'i', ctrlKey: true, descriptionKey: 'app.shortcutDetails' },
  { id: 'palette', key: 'p', ctrlKey: true, descriptionKey: 'app.shortcutPalette' },
] as const satisfies ReadonlyArray<ShortcutSpec>;

type ShortcutId = (typeof SHORTCUT_SPECS)[number]['id'];

const SAMPLE_DOCUMENT_NAME = 'Built-in sample.docx';

const ANCHOR_REFRESH_FIRST_DELAY_MS = 180;
const ANCHOR_REFRESH_RETRY_DELAY_MS = 250;
const ANCHOR_REFRESH_DEFAULT_ATTEMPTS = 10;

function prefersCompactLayout(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }

  try {
    return window.matchMedia(COMPACT_LAYOUT_MEDIA_QUERY).matches;
  } catch {
    return false;
  }
}

function createSampleSource(): EditorSource {
  return {
    kind: 'sample',
    name: SAMPLE_DOCUMENT_NAME,
    document: createDemoDocument(),
  };
}

function isSavedSource(source: EditorSource): source is Extract<EditorSource, { kind: 'saved-document' }> {
  return source.kind === 'saved-document';
}

function areAnchorsEqual(currentAnchors: AnchorTarget[], nextAnchors: AnchorTarget[]) {
  if (currentAnchors.length !== nextAnchors.length) {
    return false;
  }

  for (let index = 0; index < currentAnchors.length; index += 1) {
    const current = currentAnchors[index];
    const next = nextAnchors[index];

    if (
      current?.id !== next?.id ||
      current?.label !== next?.label ||
      current?.pageNumber !== next?.pageNumber ||
      current?.styleId !== next?.styleId
    ) {
      return false;
    }
  }

  return true;
}

export default function App() {

  const editorRef = useRef<DocxEditorRef>(null);
  const editorHostRef = useRef<HTMLDivElement>(null);
  const refreshTimerRef = useRef<number | null>(null);
  const lastSelectionStateRef = useRef<SelectionState | null>(null);
  const sourceEpochRef = useRef(0);
  const editRevisionRef = useRef(0);
  const savePendingRef = useRef(false);
  const { isAuthGated, openPage, openLibrary, openSettings, openSignIn, providers, isAnonymous } =
    useAuthGate();
  const { language, t } = useTranslation();

  // Signing out clears the session cookie; a reload re-runs the auth gate,
  // which routes back to the landing page.
  const handleSignOut = useCallback(async () => {
    try {
      await logout();
    } catch {
      // The reload re-checks the session regardless of the logout result.
    }
    // Drop the remembered document and layout so the next person on this
    // machine does not reopen the previous user's work.
    resetAppStore();
    window.location.reload();
  }, []);

  const activeParaIdRef = useRef<string | null>(null);
  const anchorsRef = useRef<AnchorTarget[]>([]);
  const lastLibraryErrorRef = useRef<string | null>(null);
  const lastVersionErrorRef = useRef<string | null>(null);
  const flashHighlightCancelRef = useRef<(() => void) | null>(null);

  const initialDeepLink = useMemo(() => readDeepLink(window.location.search), []);
  // Read once: persist() hydrates synchronously from localStorage, so the store
  // already holds the previous session's document during the first render.
  const initialOpenDocument = useMemo(() => useAppStore.getState().openDocument, []);
  const [source, setSource] = useState<EditorSource>(() => createSampleSource());
  // Saving updates library identity, not the mounted SDK's input. Only an
  // explicit load replaces that input; otherwise it would reparse older bytes.
  const [editorInput, setEditorInput] = useState(source);
  const [editorKey, setEditorKey] = useState(0);
  const [pendingDeepLinkParaId, setPendingDeepLinkParaId] = useState<string | null>(
    initialDeepLink.paraId,
  );
  const [currentPage, setCurrentPage] = useState<number | null>(1);
  const [statusMessage, setStatusMessage] = useState('Ready.');
  const [isDirty, setIsDirty] = useState(false);
  const [showShortcutHelp, setShowShortcutHelp] = useState(false);
  const [showCommandPalette, setShowCommandPalette] = useState(false);
  const [showAiPanel, setShowAiPanel] = useState(false);
  const showSidebar = useAppStore((state) => state.showSidebar);
  const setShowSidebar = useAppStore((state) => state.setShowSidebar);
  const showInfo = useAppStore((state) => state.showInfo);
  const setShowInfo = useAppStore((state) => state.setShowInfo);
  const editorMode = useAppStore((state) => state.editorMode);
  const setEditorMode = useAppStore((state) => state.setEditorMode);
  const setOpenDocument = useAppStore((state) => state.setOpenDocument);
  const [lastSavedAt, setLastSavedAt] = useState<string | null>(null);
  const [mediaItems, setMediaItems] = useState<MediaItem[]>([]);
  const hasHandledInitialDeepLink = useRef(false);

  useEffect(() => () => { sourceEpochRef.current += 1; }, []);

  // Use toast manager hook
  const { toasts, pushToast, dismissToast } = useToastManager();

  const { runCommand } = useDocumentCommands({ pushToast, setStatusMessage, translate: t });

  const {
    currentDocumentId,
    currentDocumentVersions,
    documentName,
    isLoadingDocuments,
    isLoadingVersions,
    isSaving,
    libraryError,
    savedDocuments,
    setCurrentDraft,
    setDocumentName,
    versionError,
    refreshDocuments,
    refreshVersions,
    saveCurrentDocument,
    openSavedDocument,
    renameSavedDocument,
    deleteSavedDocument,
    duplicateSavedDocument,
    restoreDocumentVersion,
    readSavedDocumentBuffer,
    readVersionBuffer,
  } = useDocumentLibrary({
    initialDocumentName: SAMPLE_DOCUMENT_NAME,
  });

  const { status: apiStatus } = useApiStatus();

  const { theme, toggleTheme } = useTheme();

  const {
    anchors,
    setAnchors,
    filteredAnchors,
    activeParaId,
    setActiveParaId,
    searchQuery,
    setSearchQuery,
    filterStyle,
    setFilterStyle,
    uniqueStyles,
    resetFilters,
  } = useAnchors();

  const [wordCount, setWordCount] = useState(0);
  const [pageCount, setPageCount] = useState(1);

  const getEditorBuffer = useCallback(async () => {
    try {
      const buffer = await editorRef.current?.save();
      return buffer?.byteLength ? buffer : null;
    } catch {
      return null;
    }
  }, []);

  const recoveryAutosaveDelayMs = source.kind === 'saved-document' ? 5000 : 2500;

  const { recoverySnapshot, discardRecovery } = useRecoveryDraft({
    sourceKind: source.kind,
    documentId: currentDocumentId,
    documentName,
    activeParaId,
    isDirty,
    getBuffer: getEditorBuffer,
    autosaveDelayMs: recoveryAutosaveDelayMs,
  });

  const confirmDiscardChanges = useCallback(() => {
    return !isDirty || window.confirm('Discard the unsaved changes in the current document?');
  }, [isDirty]);

  useEffect(() => {
    if (!isDirty) return;

    const warnBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };

    window.addEventListener('beforeunload', warnBeforeUnload);
    return () => window.removeEventListener('beforeunload', warnBeforeUnload);
  }, [isDirty]);

  const currentTargetLabel = useMemo(
    () => anchors.find((anchor) => anchor.id === activeParaId)?.label ?? 'No paragraph selected',
    [activeParaId, anchors],
  );

  useEffect(() => {
    activeParaIdRef.current = activeParaId;
  }, [activeParaId]);

  useEffect(() => {
    anchorsRef.current = anchors;
  }, [anchors]);

  useEffect(() => {
    if (libraryError && libraryError !== lastLibraryErrorRef.current) {
      setStatusMessage(t('app.libraryIssue'));
      pushToast('error', libraryError);
    }

    lastLibraryErrorRef.current = libraryError;
  }, [libraryError, pushToast, t]);

  useEffect(() => {
    if (versionError && versionError !== lastVersionErrorRef.current) {
      setStatusMessage(t('app.versionHistoryIssue'));
      pushToast('error', versionError);
    }

    lastVersionErrorRef.current = versionError;
  }, [pushToast, versionError, t]);

  const refreshAnchors = useCallback(() => {
    const editor = editorRef.current;
    if (!editor) {
      return false;
    }

    const totalPages = editor.getTotalPages();
    if (!Number.isInteger(totalPages) || totalPages < 1) {
      return false;
    }

    const pages: PageContent[] = [];
    for (let pageNumber = 1; pageNumber <= totalPages; pageNumber += 1) {
      const page = editor.getPageContent(pageNumber);
      if (page) {
        pages.push(page);
      }
    }

    setPageCount(totalPages);
    setWordCount(
      editor.getAgent()?.getWordCount() ??
      pages.reduce((count, page) => count + (page.text.match(/\S+/g)?.length ?? 0), 0),
    );
    setMediaItems(scanForMedia(editor));

    const nextAnchors = collectAnchorTargets(pages);
    const nextActiveParaId = resolveActiveAnchorId({
      anchors: nextAnchors,
      selectionInfo: editor.getSelectionInfo(),
      selectionState: lastSelectionStateRef.current,
      fallbackActiveParaId: activeParaIdRef.current,
      preferFirstAnchor: true,
    });
    const anchorsChanged = !areAnchorsEqual(anchorsRef.current, nextAnchors);

    startTransition(() => {
      if (anchorsChanged) {
        setAnchors(nextAnchors);
      }
      setActiveParaId(nextActiveParaId);
      setCurrentPage(editor.getCurrentPage());
    });

    if (anchorsChanged && nextAnchors.length > 0) {
      setStatusMessage(t('app.indexed', { paragraphs: nextAnchors.length, pages: totalPages }));
    }

    return nextAnchors.length > 0;
  }, [setActiveParaId, setAnchors, t]);

  const scheduleAnchorRefresh = useCallback(
    (attempts = ANCHOR_REFRESH_DEFAULT_ATTEMPTS) => {
      if (refreshTimerRef.current) {
        window.clearTimeout(refreshTimerRef.current);
      }

      const schedule = (remaining: number, isFirstAttempt: boolean) => {
        refreshTimerRef.current = window.setTimeout(() => {
          const refreshWorked = refreshAnchors();
          if (!refreshWorked && remaining > 1) {
            schedule(remaining - 1, false);
          }
        }, isFirstAttempt ? ANCHOR_REFRESH_FIRST_DELAY_MS : ANCHOR_REFRESH_RETRY_DELAY_MS);
      };

      schedule(attempts, true);
    },
    [refreshAnchors],
  );

  useEffect(() => {
    scheduleAnchorRefresh();
    return () => {
      if (refreshTimerRef.current) {
        window.clearTimeout(refreshTimerRef.current);
      }
    };
  }, [editorKey, scheduleAnchorRefresh, source]);

  const loadEditorSource = useCallback(
    (nextSource: EditorSource) => {
      sourceEpochRef.current += 1;
      setSource(nextSource);
      setEditorInput(nextSource);
      setEditorKey((value) => value + 1);
      setIsDirty(false);
      resetFilters();
    },
    [resetFilters],
  );

  const rememberSavedSource = useCallback((documentId: string, name: string, buffer: ArrayBuffer) => {
    setSource((currentSource) => {
      if (currentSource.kind === 'saved-document' && currentSource.documentId === documentId) {
        // Only update the buffer/name metadata without triggering a full re-load if possible
        if (currentSource.name === name && currentSource.buffer === buffer) {
          return currentSource;
        }
        return {
          ...currentSource,
          name,
          buffer,
        };
      }

      return {
        kind: 'saved-document',
        name,
        documentId,
        buffer,
      };
    });
  }, []);

  const loadBuiltInSample = useCallback((skipConfirmation = false) => {
    if (!skipConfirmation && !confirmDiscardChanges()) return;

    loadEditorSource(createSampleSource());
    setCurrentDraft({ name: SAMPLE_DOCUMENT_NAME, documentId: null });
    setPendingDeepLinkParaId(initialDeepLink.source === 'sample' ? initialDeepLink.paraId : null);
    void discardRecovery({ sourceKind: source.kind, documentId: currentDocumentId, documentName });
    setStatusMessage(t('app.sampleReloaded'));
    pushToast('info', t('app.sampleReloaded'));
  }, [confirmDiscardChanges, currentDocumentId, discardRecovery, documentName, initialDeepLink.paraId, initialDeepLink.source, loadEditorSource, pushToast, setCurrentDraft, source.kind, t]);

  const restoreRecoverySnapshot = useCallback(
    (snapshot: RecoverySnapshot) => {
      hasHandledInitialDeepLink.current = true;

      if (snapshot.sourceKind === 'saved-document' && snapshot.documentId) {
        loadEditorSource({
          kind: 'saved-document',
          name: snapshot.documentName,
          documentId: snapshot.documentId,
          buffer: snapshot.buffer,
        });
        setCurrentDraft({
          name: snapshot.documentName,
          documentId: snapshot.documentId,
        });
        void refreshVersions(snapshot.documentId).catch(() => undefined);
      } else {
        loadEditorSource({
          kind: 'local-file',
          name: snapshot.documentName,
          buffer: snapshot.buffer,
        });
        setCurrentDraft({
          name: snapshot.documentName,
          documentId: null,
        });
      }

      setPendingDeepLinkParaId(snapshot.activeParaId);
      setIsDirty(true);
      discardRecovery();

      const message = t('app.restoredWork', { name: snapshot.documentName });

      setStatusMessage(message);
      pushToast('info', message);
    },
    [discardRecovery, loadEditorSource, pushToast, refreshVersions, setCurrentDraft, t],
  );

  useEffect(() => {
    let isCancelled = false;
    const deepLinkDocumentId =
      initialDeepLink.source === 'saved' ? initialDeepLink.documentId : null;
    // A refresh has no deep link, so fall back to the document this browser had
    // open. Guards run deep link first: an explicit link always wins.
    const rememberedDocumentId =
      initialOpenDocument?.kind === 'saved-document' ? initialOpenDocument.documentId : null;
    const documentIdToOpen = deepLinkDocumentId ?? rememberedDocumentId;

    if (!hasHandledInitialDeepLink.current && documentIdToOpen) {
      const fromDeepLink = Boolean(deepLinkDocumentId);
      void (async () => {
        try {
          const openedDocument = await openSavedDocument(documentIdToOpen);
          if (isCancelled) {
            return;
          }
          // StrictMode cancels and replays startup effects. Only a live
          // completion handles the link; a cancelled attempt must allow retry.
          hasHandledInitialDeepLink.current = true;

          loadEditorSource({
            kind: 'saved-document',
            name: openedDocument.name,
            documentId: openedDocument.id,
            buffer: openedDocument.buffer,
          });
          setPendingDeepLinkParaId(initialDeepLink.paraId);
          setStatusMessage(t('app.openedFromDeepLink', { name: openedDocument.name }));
          pushToast('info', t('app.openedFromDeepLink', { name: openedDocument.name }));
          setLastSavedAt(new Date().toISOString());
          initialRestorePendingRef.current = false;
        } catch (error) {
          if (isCancelled) {
            return;
          }
          hasHandledInitialDeepLink.current = true;

          initialRestorePendingRef.current = false;
          // A remembered document that no longer exists (or is no longer
          // readable) must not produce this toast on every future load.
          if (!fromDeepLink) {
            setOpenDocument(null);
          }

          const message = error instanceof Error ? error.message : 'Deep link open failed.';
          setStatusMessage(t('app.deepLinkFailed'));
          pushToast('error', message);
        }
      })();
    }

    return () => {
      isCancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialDeepLink.documentId, initialDeepLink.paraId, initialDeepLink.source, t]);


  useEffect(() => {
    if (!pendingDeepLinkParaId) {
      return;
    }

    if (!anchors.some((anchor) => anchor.id === pendingDeepLinkParaId)) {
      return;
    }

    const timerId = window.setTimeout(() => {
      const editor = editorRef.current;
      const anchor = anchors.find((item) => item.id === pendingDeepLinkParaId);
      if (!editor || !anchor) {
        return;
      }

      editor.scrollToPage(anchor.pageNumber);
      editor.scrollToParaId(pendingDeepLinkParaId);
      setActiveParaId(pendingDeepLinkParaId);
      setCurrentPage(anchor.pageNumber);
      setPendingDeepLinkParaId(null);
    }, 120);

    return () => {
      window.clearTimeout(timerId);
    };
  }, [anchors, pendingDeepLinkParaId, setActiveParaId]);

  const sourceDocumentId = isSavedSource(source) ? source.documentId : null;
  /** Deep-link `source` value for whatever is actually open in the editor. */
  const sourceKindForUrl = isSavedSource(source)
    ? 'saved'
    : source.kind === 'sample'
      ? 'sample'
      : null;
  // True until the remembered document has been reopened (or given up on). The
  // editor holds the default sample in the meantime, and recording that would
  // clobber the very value we are restoring.
  const initialRestorePendingRef = useRef(
    Boolean(initialOpenDocument?.kind === 'saved-document' && initialOpenDocument.documentId),
  );

  useEffect(() => {
    if (initialRestorePendingRef.current) {
      return;
    }

    setOpenDocument({
      kind: source.kind,
      documentId: sourceDocumentId,
      name: source.name,
    });
  }, [setOpenDocument, source.kind, source.name, sourceDocumentId]);

  useEffect(() => {
    // Mount only: a stored layout comes from whatever window it was saved on, so
    // a phone must not reopen the desktop drawers.
    if (prefersCompactLayout()) {
      setShowSidebar(false);
      setShowInfo(false);
    }
  }, [setShowInfo, setShowSidebar]);

  useEffect(() => {
    // Derived from the editor's own source, not from the library's
    // currentDocumentId: the deep-link restore sets `source` without setting the
    // library draft, so mixing the two rewrote a saved document's link as
    // `source=sample` and the next refresh reopened the sample instead.
    const nextSearch = buildDeepLinkSearch({
      source: sourceKindForUrl,
      documentId: sourceDocumentId,
      paraId: activeParaId,
    });

    if (nextSearch !== window.location.search) {
      const nextUrl = `${window.location.pathname}${nextSearch}`;
      window.history.replaceState(null, '', nextUrl);
    }
  }, [activeParaId, sourceDocumentId, sourceKindForUrl]);

  const handleDocumentNameChange = useCallback(
    (name: string) => {
      if (name !== documentName) {
        editRevisionRef.current += 1;
        setIsDirty(true);
        setStatusMessage(t('app.unsavedChanges'));
      }

      setDocumentName(name);
    },
    [documentName, setDocumentName, t],
  );

  // On compact (drawer) layouts, only one drawer is shown at a time; on
  // desktop both sidebars toggle independently.
  const handleToggleSidebar = useCallback(() => {
    const opening = !showSidebar;
    setShowSidebar(opening);
    if (opening && prefersCompactLayout()) {
      setShowInfo(false);
    }
  }, [setShowInfo, setShowSidebar, showSidebar]);

  const handleToggleInfo = useCallback(() => {
    const opening = !showInfo;
    setShowInfo(opening);
    if (opening && prefersCompactLayout()) {
      setShowSidebar(false);
    }
  }, [setShowInfo, setShowSidebar, showInfo]);

  const closeDrawers = useCallback(() => {
    setShowSidebar(false);
    setShowInfo(false);
  }, [setShowInfo, setShowSidebar]);

  const closeSidebar = useCallback(() => {
    setShowSidebar(false);
  }, [setShowSidebar]);

  const closeInfo = useCallback(() => {
    setShowInfo(false);
  }, [setShowInfo]);

  // Escape closes open drawers on compact (drawer) layouts without touching
  // dialogs such as the command palette or the shortcut help modal.
  useEffect(() => {
    if (!showSidebar && !showInfo) {
      return;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) {
        return;
      }

      if (showCommandPalette || showShortcutHelp) {
        return;
      }

      if (!prefersCompactLayout()) {
        return;
      }

      closeDrawers();
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [closeDrawers, showCommandPalette, showShortcutHelp, showInfo, showSidebar]);

  const handleHeaderRefresh = useCallback(() => {
    scheduleAnchorRefresh();
  }, [scheduleAnchorRefresh]);

  const handleFileChange = useCallback(
    async (event: ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      if (!file) return;
      if (!confirmDiscardChanges()) {
        event.target.value = '';
        return;
      }

      try {
        if (!/\.docx$/i.test(file.name) || file.size > 50 * 1024 * 1024) {
          throw new Error('Choose a .docx file no larger than 50 MiB.');
        }

        const buffer = await file.arrayBuffer();
        const signature = new Uint8Array(buffer, 0, Math.min(4, buffer.byteLength));
        if (signature.length < 4 || signature[0] !== 0x50 || signature[1] !== 0x4b || signature[2] !== 0x03 || signature[3] !== 0x04) {
          throw new Error('The selected file is not a valid DOCX document.');
        }
        loadEditorSource({
          kind: 'local-file',
          name: file.name,
          buffer,
        });
        setCurrentDraft({ name: file.name, documentId: null });
        setStatusMessage(t('app.loaded', { name: file.name }));
        pushToast('info', t('app.loaded', { name: file.name }));
      } catch (error) {
        const message = error instanceof Error ? error.message : 'File read error.';
        setStatusMessage(t('app.fileLoadFailed'));
        pushToast('error', message);
      } finally {
        event.target.value = '';
      }
    },
    [confirmDiscardChanges, loadEditorSource, pushToast, setCurrentDraft, t],
  );

  /**
   * Bookkeeping shared by a manual save and an autosave, so the two cannot
   * drift. Deliberately silent: autosave calls it every few seconds.
   */
  const applySavedDocument = useCallback(
    (savedDocument: { id: string; name: string }, buffer: ArrayBuffer, sourceEpoch: number, editRevision: number) => {
      if (sourceEpoch !== sourceEpochRef.current) return;
      setLastSavedAt(new Date().toISOString());
      rememberSavedSource(savedDocument.id, savedDocument.name, buffer);
      // The server acknowledged the exported bytes, not edits made since
      // export began. Keep those edits and their recovery snapshot intact.
      if (editRevision !== editRevisionRef.current) return;
      void discardRecovery({ sourceKind: source.kind, documentId: currentDocumentId, documentName });
      setIsDirty(false);
    },
    [currentDocumentId, discardRecovery, documentName, rememberSavedSource, source.kind],
  );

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
          source.kind === 'saved-document'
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
    getEditorBuffer,
    isSaving,
    pushToast,
    runCommand,
    saveCurrentDocument,
    source.kind,
  t]);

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
  }, [applySavedDocument, getEditorBuffer, isSaving, saveCurrentDocument, t]);

  // Only an already-saved document autosaves: creating a document on the user's
  // behalf from the sample or a local file would be a surprise, so their first
  // save stays explicit and autosave takes over afterwards.
  useAutosave({
    enabled: source.kind === 'saved-document',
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
    if (queuedKind === 'autosave' && source.kind !== 'saved-document') return;
    const queuedSave = queuedKind === 'autosave' ? handleAutosave : handleSaveDocument;
    void queuedSave();
  }, [handleAutosave, handleSaveDocument, isDirty, isSaving, source.kind]);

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
    getEditorBuffer,
    isSaving,
    pushToast,
    runCommand,
    saveCurrentDocument,
  t]);

  const handleDownloadCurrent = useCallback(async () => {
    const buffer = await getEditorBuffer();
    if (!buffer) {
      setStatusMessage(t('app.downloadFailed'));
      pushToast('error', t('app.noBuffer'));
      return;
    }

    downloadBufferAsDocx(documentName, buffer);
    setStatusMessage(t('app.downloaded', { name: documentName }));
    pushToast('success', t('app.downloaded', { name: documentName }));
  }, [documentName, getEditorBuffer, pushToast, t]);

  const handleOpenSavedDocument = useCallback(
    async (documentId: string) => {
      if (!confirmDiscardChanges()) return;

      const openedDocument = await runCommand(
        'app.commandOpen',
        () => openSavedDocument(documentId),
        {
          successMessage: (result) => t('app.openedFromLibrary', { name: result.name }),
        },
      );
      if (!openedDocument) {
        return;
      }

      loadEditorSource({
        kind: 'saved-document',
        name: openedDocument.name,
        documentId: openedDocument.id,
        buffer: openedDocument.buffer,
      });
    },
    [confirmDiscardChanges, loadEditorSource, openSavedDocument, runCommand, t],
  );

  const handleReloadDocument = useCallback(async () => {
    if (!confirmDiscardChanges()) return;

    if (source.kind === 'sample') {
      loadBuiltInSample(true);
      return;
    }

    if (source.kind === 'saved-document' && currentDocumentId === source.documentId) {
      const reopenedDocument = await runCommand(
        'app.commandReload',
        () => openSavedDocument(source.documentId),
        {
          successMessage: (result) => t('app.reloadedFromLibrary', { name: result.name }),
          successTone: 'info',
        },
      );
      if (!reopenedDocument) {
        return;
      }

      loadEditorSource({
        kind: 'saved-document',
        name: reopenedDocument.name,
        documentId: reopenedDocument.id,
        buffer: reopenedDocument.buffer,
      });
      void discardRecovery({ sourceKind: source.kind, documentId: currentDocumentId, documentName });
      return;
    }

    loadEditorSource({
      ...source,
      buffer: source.buffer.slice(0),
    });
    void discardRecovery({ sourceKind: source.kind, documentId: currentDocumentId, documentName });
    setStatusMessage(t('app.reloaded', { name: source.name }));
    pushToast('info', t('app.reloaded', { name: source.name }));
  }, [
    confirmDiscardChanges,
    currentDocumentId,
    discardRecovery,
    documentName,
    loadBuiltInSample,
    loadEditorSource,
    openSavedDocument,
    pushToast,
    runCommand,
    source,
  t]);

  const handleExportMarkdown = useCallback(() => {
    if (!editorRef.current) return;
    try {
      const markdown = convertToMarkdown(editorRef.current);
      downloadMarkdown(documentName || 'document', markdown);
      pushToast('success', t('app.exportedMarkdown'));
    } catch {
      pushToast('error', t('app.exportMarkdownFailed'));
    }
  }, [documentName, pushToast, t]);

  const handlePrintPDF = useCallback(() => {
    editorRef.current?.openPrintPreview();
  }, []);

  const handleRefreshDocuments = useCallback(async () => {
      await runCommand('documents.refresh', () => refreshDocuments(), {
      successMessage: () => t('app.savedDocumentsRefreshed'),
    });
  }, [refreshDocuments, runCommand, t]);

  const handleRenameSavedDocument = useCallback(
    async (documentId: string, name: string) => {
      const renamedDocument = await runCommand(
        'app.commandRename',
        () => renameSavedDocument(documentId, name),
        { successMessage: (result) => t('app.renamed', { name: result.name }) },
      );
      if (!renamedDocument) {
        return;
      }

      if (isSavedSource(source) && source.documentId === documentId) {
        rememberSavedSource(documentId, renamedDocument.name, source.buffer);
      }
    },
    [rememberSavedSource, renameSavedDocument, runCommand, source, t],
  );

  const handleDeleteSavedDocument = useCallback(
    async (documentId: string) => {
      const deletedDocument = savedDocuments.find((document) => document.id === documentId) ?? null;

      const deletesCurrentDocument = isSavedSource(source) && source.documentId === documentId;
      if (deletesCurrentDocument && !confirmDiscardChanges()) return;

      const deleted = await runCommand(
        'app.commandDelete',
        () => deleteSavedDocument(documentId),
        {
          successMessage: () =>
            deletedDocument
              ? t('app.deleted', { name: deletedDocument.name })
              : t('app.deletedGeneric'),
        },
      );

      if (deletesCurrentDocument && deleted) {
        loadBuiltInSample(true);
      }
    },
    [
      confirmDiscardChanges,
      deleteSavedDocument,
      loadBuiltInSample,
      runCommand,
      savedDocuments,
      source,
    t],
  );

  const handleDuplicateSavedDocument = useCallback(
    async (documentId: string) => {
      await runCommand('app.commandDuplicate', () => duplicateSavedDocument(documentId), {
        successMessage: (result) => t('app.duplicated', { name: result.name }),
      });
    },
    [duplicateSavedDocument, runCommand, t],
  );

  const handleDownloadSavedDocument = useCallback(
    async (documentId: string) => {
      const savedDocument =
        savedDocuments.find((document) => document.id === documentId) ?? null;
      const name = savedDocument?.name ?? documentName;

      const buffer = await runCommand('app.commandDownload', () => readSavedDocumentBuffer(documentId), {
        successMessage: () => t('app.downloaded', { name }),
      });
      if (!buffer) {
        return;
      }

      downloadBufferAsDocx(name, buffer);
    },
    [documentName, readSavedDocumentBuffer, runCommand, savedDocuments, t],
  );

  const handleRestoreVersion = useCallback(
    async (documentId: string, versionId: string) => {
      if (!confirmDiscardChanges()) return;
      const sourceEpoch = sourceEpochRef.current;
      const editRevision = editRevisionRef.current;

      const restored = await runCommand(
        'app.commandRestoreVersion',
        () => restoreDocumentVersion(documentId, versionId),
        {
          successMessage: (result) => t('app.restoredVersion', { name: result.document.name }),
        },
      );
      if (!restored || sourceEpoch !== sourceEpochRef.current || editRevision !== editRevisionRef.current) {
        return;
      }

      loadEditorSource({
        kind: 'saved-document',
        name: restored.document.name,
        documentId,
        buffer: restored.buffer,
      });
      void discardRecovery({ sourceKind: 'saved-document', documentId, documentName: restored.document.name });
    },
    [
      confirmDiscardChanges,
      discardRecovery,
      loadEditorSource,
      restoreDocumentVersion,
      runCommand,
    t],
  );

  const handleDownloadVersion = useCallback(
    async (documentId: string, versionId: string) => {
      const version =
        currentDocumentVersions.find((entry) => entry.id === versionId) ?? null;
      const name = version?.name ?? documentName;

      const buffer = await runCommand(
        'app.commandDownloadVersion',
        () => readVersionBuffer(documentId, versionId),
        { successMessage: () => t('app.downloaded', { name }) },
      );
      if (!buffer) {
        return;
      }

      downloadBufferAsDocx(name, buffer);
    },
    [currentDocumentVersions, documentName, readVersionBuffer, runCommand, t],
  );

  const handleRestoreRecovery = useCallback(async () => {
    if (!recoverySnapshot) {
      return;
    }
    if (!confirmDiscardChanges()) return;

    await restoreRecoverySnapshot(recoverySnapshot);
  }, [confirmDiscardChanges, recoverySnapshot, restoreRecoverySnapshot]);

  const jumpToAnchor = useCallback(
    (paraId: string) => {
      const editor = editorRef.current;
      const anchor = anchors.find((item) => item.id === paraId);
      if (anchor) {
        editor?.scrollToPage(anchor.pageNumber);
      }

      const didScroll = editor?.scrollToParaId(paraId) ?? false;
      if (!didScroll) {
        return;
      }

      setActiveParaId(paraId);
      setCurrentPage(anchor?.pageNumber ?? editor?.getCurrentPage() ?? null);

      const root = editorHostRef.current;
      if (root) {
        flashHighlightCancelRef.current?.();
        flashHighlightCancelRef.current = flashParagraphHighlight(root, window.getSelection());
      }
    },
    [anchors, setActiveParaId],
  );

  const jumpToMedia = useCallback(
    (item: MediaItem) => {
      if (item.paraId) {
        jumpToAnchor(item.paraId);
        return;
      }

      const editor = editorRef.current;
      if (!editor) return;
      editor.scrollToPosition(item.position);
      setCurrentPage(editor.getCurrentPage() ?? null);
    },
    [jumpToAnchor],
  );

  const commandActions = useMemo(() => [
    { id: 'save', label: t('app.actionSave'), section: t('app.actionSection'), handler: handleSaveDocument },
    { id: 'save-as', label: t('app.actionSaveAs'), section: t('app.actionSection'), handler: handleSaveAsDocument },
    { id: 'export', label: t('app.actionExport'), section: t('app.actionSection'), handler: handleDownloadCurrent },
    { id: 'sample', label: t('app.actionSample'), section: t('app.actionSection'), handler: loadBuiltInSample },
    { id: 'toggle-sidebar', label: t('app.actionToggleSidebar'), section: t('app.actionSection'), handler: handleToggleSidebar },
    { id: 'toggle-info', label: t('app.actionToggleInfo'), section: t('app.actionSection'), handler: handleToggleInfo },
    {
      id: 'help',
      label: t('app.actionHelp'),
      section: t('app.actionSection'),
      handler: () => {
        setShowShortcutHelp(true);
        setShowCommandPalette(false);
      },
    },
    { id: 'docs', label: t('app.actionDocs'), section: t('app.helpSection'), handler: () => openPage('docs') },
    { id: 'changelog', label: t('app.actionChangelog'), section: t('app.helpSection'), handler: () => openPage('changelog') },
    { id: 'home', label: t('app.actionHome'), section: t('app.helpSection'), handler: () => openPage('landing') },
  ], [handleDownloadCurrent, handleSaveAsDocument, handleSaveDocument, handleToggleInfo, handleToggleSidebar, loadBuiltInSample, openPage, t]);

  const shortcutHandlers: Record<ShortcutId, () => void> = {
    save: handleSaveDocument,
    open: () => {
      const fileInput = document.querySelector<HTMLInputElement>('input[type="file"][accept*=".docx"]');
      fileInput?.click();
    },
    'save-as': handleSaveAsDocument,
    help: () => {
      setShowShortcutHelp((show) => !show);
      setShowCommandPalette(false);
    },
    outline: handleToggleSidebar,
    details: handleToggleInfo,
    palette: () => {
      setShowCommandPalette((show) => !show);
      setShowShortcutHelp(false);
    },
  };

  const keyboardShortcuts = SHORTCUT_SPECS.map((spec) => ({
    ...spec,
    handler: shortcutHandlers[spec.id],
  }));

  useKeyboardShortcuts({ shortcuts: keyboardShortcuts, enabled: true });

  // The shortcut matcher accepts Ctrl or Meta (Cmd) interchangeably, so the
  // help modal shows the modifier the visitor's platform actually uses.
  const modifierLabel = useMemo(() => {
    if (typeof navigator === 'undefined') return 'Ctrl';
    return /Mac|iPhone|iPad|iPod/i.test(navigator.platform) ? 'Cmd' : 'Ctrl';
  }, []);

  const shortcutHelpEntries = SHORTCUT_SPECS.map((spec: ShortcutSpec) => ({
    keys: [modifierLabel, ...(spec.shiftKey ? ['Shift'] : []), spec.key.toUpperCase()],
    description: t(spec.descriptionKey),
  }));

  return (
    <div className="app-shell">
      <Header
        showSidebar={showSidebar}
        onToggleSidebar={handleToggleSidebar}
        showInfo={showInfo}
        onToggleInfo={handleToggleInfo}
        theme={theme}
        onToggleTheme={toggleTheme}
        documentName={documentName}
        onDocumentNameChange={handleDocumentNameChange}
        isDirty={isDirty}
        apiStatus={apiStatus}
        onLoadSample={loadBuiltInSample}
        onReload={handleReloadDocument}
        canReload={source.kind !== 'sample'}
        onFileChange={handleFileChange}
        onSave={handleSaveDocument}
        onSaveAs={handleSaveAsDocument}
        onDownloadCurrent={handleDownloadCurrent}
        isSaving={isSaving}
        onRefresh={handleHeaderRefresh}
        sourceKind={source.kind}
        onExportMarkdown={handleExportMarkdown}
        onPrintPDF={handlePrintPDF}
        editorMode={editorMode}
        onEditorModeChange={setEditorMode}
        onSignOut={isAuthGated ? handleSignOut : undefined}
        onShowDocs={() => openPage('docs')}
        onShowChangelog={() => openPage('changelog')}
        onShowHome={() => openPage('landing')}
        onShowLibrary={openLibrary}
        onShowSettings={openSettings}
        onShowAssistant={() => setShowAiPanel(true)}
        onShowSignIn={openSignIn}
        signInProviders={providers}
        isAnonymous={isAnonymous}
      />

      {isAnonymous && <GuestBanner providers={providers} onSignIn={openSignIn} />}

      {(showSidebar || showInfo) && (
        <div
          className="drawer-backdrop"
          aria-hidden="true"
          onClick={closeDrawers}
        />
      )}

      <main
        className={`workspace ${!showSidebar ? 'sidebar--hidden' : ''} ${!showInfo ? 'info--hidden' : ''
          }`}
      >
        {showSidebar && (
          <Sidebar
            anchors={anchors}
            filteredAnchors={filteredAnchors}
            activeParaId={activeParaId}
            onJump={jumpToAnchor}
            searchQuery={searchQuery}
            onSearchChange={setSearchQuery}
            filterStyle={filterStyle}
            onStyleChange={setFilterStyle}
            uniqueStyles={uniqueStyles}
            onResetFilters={resetFilters}
            onClose={closeSidebar}
          />
        )}

        <section className="editor-panel">
          <div className="status-bar">
            <span className="status-bar__message">{statusMessage}</span>
          </div>
          <div ref={editorHostRef} className="editor-host">
            <DocxEditor
              key={editorKey}
              ref={editorRef}
              document={editorInput.kind === 'sample' ? editorInput.document : undefined}
              documentBuffer={editorInput.kind !== 'sample' ? editorInput.buffer : undefined}
              // Parsing can finish after the bounded startup scan has expired.
              onEditorViewReady={() => scheduleAnchorRefresh()}
              mode={editorMode}
              onModeChange={setEditorMode}
              // The editor's built-in UI follows the active language: English
              // needs no catalog (its strings are English by default and unset
              // keys fall back), Vietnamese is overridden with our catalog.
              i18n={language === 'vi' ? editorVi : undefined}
              className="docx-editor-frame"
              agentPanel={{
                title: t('header.aiAssistant'),
                open: showAiPanel,
                onOpenChange: setShowAiPanel,
                render: ({ close }) => (
                  <AiPanel
                    editorRef={editorRef}
                    documentName={documentName}
                    onDocumentChanged={() => {
                      editRevisionRef.current += 1;
                      setIsDirty(true);
                      setStatusMessage(t('app.unsavedChanges'));
                      scheduleAnchorRefresh();
                    }}
                    close={() => {
                      setShowAiPanel(false);
                      close();
                    }}
                  />
                ),
              }}
              onChange={() => {
                editRevisionRef.current += 1;
                setIsDirty(true);
                setStatusMessage(t('app.unsavedChanges'));
                scheduleAnchorRefresh();
              }}
              onSelectionChange={(selectionState) => {
                lastSelectionStateRef.current = selectionState;
                const nextActiveParaId = resolveActiveAnchorId({
                  anchors,
                  selectionInfo: editorRef.current?.getSelectionInfo() ?? null,
                  selectionState,
                  fallbackActiveParaId: activeParaIdRef.current,
                });
                const nextCurrentPage = editorRef.current?.getCurrentPage() ?? null;

                startTransition(() => {
                  setActiveParaId(nextActiveParaId);
                  setCurrentPage(nextCurrentPage);
                });
              }}
            />
          </div>

          <EditorStatusBar
            wordCount={wordCount}
            pageCount={pageCount}
            currentPage={currentPage}
            lastSavedAt={lastSavedAt}
            isDirty={isDirty}
            onShowShortcuts={() => setShowShortcutHelp(true)}
          />
        </section>

        {showInfo && (
          <RightSidebar
            activeParaId={activeParaId}
            documentName={documentName}
            currentPage={currentPage}
            currentTargetLabel={currentTargetLabel}
            currentDocumentId={currentDocumentId}
            currentDocumentVersions={currentDocumentVersions}
            savedDocuments={savedDocuments}
            isLoadingDocuments={isLoadingDocuments}
            isLoadingVersions={isLoadingVersions}
            recoverySnapshot={recoverySnapshot}
            mediaItems={mediaItems}
            onRestoreRecovery={handleRestoreRecovery}
            onDiscardRecovery={() => { void discardRecovery(); }}
            onOpenDocument={handleOpenSavedDocument}
            onRenameDocument={handleRenameSavedDocument}
            onDeleteDocument={handleDeleteSavedDocument}
            onDuplicateDocument={handleDuplicateSavedDocument}
            onDownloadDocument={handleDownloadSavedDocument}
            onRefreshDocuments={handleRefreshDocuments}
            onRestoreVersion={handleRestoreVersion}
            onDownloadVersion={handleDownloadVersion}
              onJumpToMedia={jumpToMedia}
            onClose={closeInfo}
          />
        )}
      </main>

      <ShortcutHelpModal
        isOpen={showShortcutHelp}
        onClose={() => setShowShortcutHelp(false)}
        shortcuts={shortcutHelpEntries}
      />

      <CommandPalette
        isOpen={showCommandPalette}
        onClose={() => setShowCommandPalette(false)}
        documents={savedDocuments}
        anchors={anchors}
        actions={commandActions}
        onOpenDocument={handleOpenSavedDocument}
        onJumpToAnchor={jumpToAnchor}
      />

      <FirstRunOnboarding />
      <ToastViewport toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}

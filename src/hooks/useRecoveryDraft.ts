import { useCallback, useEffect, useRef, useState } from 'react';

import {
  clearRecoverySnapshot,
  recoverySnapshotIdentityFromSearch,
  readRecoverySnapshot,
  saveRecoverySnapshot,
  type RecoverySnapshot,
  type RecoverySnapshotIdentity,
  type RecoverySourceKind,
} from '../lib/recoveryStore';

type UseRecoveryDraftOptions = {
  sourceKind: RecoverySourceKind;
  documentId: string | null;
  documentName: string;
  activeParaId: string | null;
  isDirty: boolean;
  getBuffer: () => Promise<ArrayBuffer | null>;
  autosaveDelayMs?: number;
};

export function useRecoveryDraft({
  sourceKind,
  documentId,
  documentName,
  activeParaId,
  isDirty,
  getBuffer,
  autosaveDelayMs = 10000,
}: UseRecoveryDraftOptions) {
  const [recoverySnapshot, setRecoverySnapshot] = useState<RecoverySnapshot | null>(null);
  const saveRecoveryTaskRef = useRef<Promise<RecoverySnapshot | null> | null>(null);
  const saveRecoveryTaskEpochRef = useRef(-1);
  const recoveryTargetRef = useRef<RecoverySnapshotIdentity | null>(
    typeof window === 'undefined' ? null : recoverySnapshotIdentityFromSearch(window.location.search),
  );
  // Bumped by every discard so in-flight saves stop applying their results.
  const saveEpochRef = useRef(0);
  const pendingWritesRef = useRef(new Map<RecoverySnapshot, Promise<void>>());

  useEffect(() => () => {
    // Export may still be pending when a different editor takes over. Never
    // attach the new editor's bytes to the old identity, including on unmount.
    saveEpochRef.current += 1;
  }, [sourceKind, documentId, documentName]);

  const refreshRecovery = useCallback(async () => {
    const snapshot = await readRecoverySnapshot(recoveryTargetRef.current);
    setRecoverySnapshot(snapshot);
    return snapshot;
  }, []);

  useEffect(() => {
    void refreshRecovery().catch(() => undefined);
  }, [refreshRecovery]);

  const discardRecovery = useCallback(async (identity?: RecoverySnapshotIdentity) => {
    const target = identity ?? recoverySnapshot ?? { sourceKind, documentId, documentName };
    saveEpochRef.current += 1;
    const discardEpoch = saveEpochRef.current;

    // An export that has not started writing is invalidated by the epoch.
    // Already-started writes must settle, but only for the discarded document.
    await Promise.allSettled([...pendingWritesRef.current]
      .filter(([snapshot]) => target.documentId
        ? snapshot.documentId === target.documentId
        : !snapshot.documentId && snapshot.sourceKind === target.sourceKind && snapshot.documentName === target.documentName)
      .map(([, write]) => write));

    if (discardEpoch !== saveEpochRef.current) {
      return;
    }

    setRecoverySnapshot(null);
    await clearRecoverySnapshot(target)
      .then(refreshRecovery)
      .catch(() => undefined);
  }, [documentId, documentName, recoverySnapshot, refreshRecovery, sourceKind]);

  const saveRecovery = useCallback(async (epoch: number) => {
    const buffer = await getBuffer();
    if (!buffer || epoch !== saveEpochRef.current) {
      return null;
    }

    const snapshot: RecoverySnapshot = {
      sourceKind,
      documentId,
      documentName,
      activeParaId,
      savedAt: new Date().toISOString(),
      buffer,
    };

    const write = saveRecoverySnapshot(snapshot);
    pendingWritesRef.current.set(snapshot, write);
    try {
      await write;
    } finally {
      pendingWritesRef.current.delete(snapshot);
    }

    if (epoch !== saveEpochRef.current) return null;

    setRecoverySnapshot(snapshot);
    return snapshot;
  }, [activeParaId, documentId, documentName, getBuffer, sourceKind]);

  const saveRecoverySafely = useCallback(() => {
    if (saveRecoveryTaskRef.current && saveRecoveryTaskEpochRef.current === saveEpochRef.current) {
      return saveRecoveryTaskRef.current;
    }

    const task = saveRecovery(saveEpochRef.current)
      .catch(() => null)
      .finally(() => {
        if (saveRecoveryTaskRef.current === task) saveRecoveryTaskRef.current = null;
      });
    saveRecoveryTaskRef.current = task;
    saveRecoveryTaskEpochRef.current = saveEpochRef.current;
    return task;
  }, [saveRecovery]);

  useEffect(() => {
    if (!isDirty) return;

    const timerId = window.setTimeout(() => {
      void saveRecoverySafely();
    }, autosaveDelayMs);

    return () => window.clearTimeout(timerId);
  }, [autosaveDelayMs, isDirty, saveRecoverySafely]);

  useEffect(() => {
    if (!isDirty) return;

    const saveWhenHidden = () => {
      if (document.visibilityState === 'hidden') void saveRecoverySafely();
    };
    const saveOnPageHide = () => {
      void saveRecoverySafely();
    };

    document.addEventListener('visibilitychange', saveWhenHidden);
    window.addEventListener('pagehide', saveOnPageHide);
    return () => {
      document.removeEventListener('visibilitychange', saveWhenHidden);
      window.removeEventListener('pagehide', saveOnPageHide);
    };
  }, [isDirty, saveRecoverySafely]);

  return {
    recoverySnapshot,
    discardRecovery,
  };
}

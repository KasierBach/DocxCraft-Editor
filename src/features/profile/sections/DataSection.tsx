import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router';

import { useTranslation } from '../../../i18n';
import { deleteAccount, exportAccount, listDocuments } from '../../../lib/documentApi';
import { triggerBlobDownload } from '../../../lib/download';
import { formatBytes, formatDateTime } from '../../../lib/format';
import { hardNavigate } from '../../../lib/navigation';
import {
  clearRecoverySnapshot,
  listRecoverySnapshots,
  type RecoverySnapshot,
} from '../../../lib/recoveryStore';
import { getWorkspaceUsage } from '../../../lib/workspaceApi';
import { useAccountActivity } from '../useAccountActivity';
import { useAuthGate } from '../../auth/AuthGateContext';

/** Export, storage, unsaved work, and account deletion. */
export function DataSection() {
  const { t, language } = useTranslation();
  const queryClient = useQueryClient();
  const { recoveryScope = 'local' } = useAuthGate();
  const isHosted = recoveryScope?.startsWith('account:') ?? false;
  const recoveryQueryKey = ['account', 'recovery', recoveryScope];
  const documentsQuery = useQuery({ queryKey: ['account', 'documents'], queryFn: listDocuments, enabled: !isHosted });
  const usageQuery = useQuery({ queryKey: ['workspace', 'usage'], queryFn: getWorkspaceUsage, enabled: isHosted });
  const recoveryQuery = useQuery({
    queryKey: recoveryQueryKey,
    queryFn: () => listRecoverySnapshots(recoveryScope),
  });
  const activity = useAccountActivity();
  const [isExporting, setIsExporting] = useState(false);
  const [exportFailed, setExportFailed] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [deleteFailed, setDeleteFailed] = useState(false);
  const [isConfirmingDelete, setIsConfirmingDelete] = useState(false);

  const snapshots = recoveryQuery.data ?? [];
  const totalBytes = isHosted
    ? usageQuery.data?.bytes
    : documentsQuery.data?.reduce((sum, document) => sum + document.sizeInBytes, 0);
  const lastExport = activity.events.find((event) => event.action === 'account.export') ?? null;

  const discardMutation = useMutation({
    mutationFn: (draft: RecoverySnapshot) => clearRecoverySnapshot(draft, recoveryScope),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: recoveryQueryKey }),
  });

  const handleExport = async () => {
    setIsExporting(true);
    setExportFailed(false);
    try {
      const json = await exportAccount();
      triggerBlobDownload('docxcraft-export.json', new Blob([json], { type: 'application/json' }));
    } catch {
      setExportFailed(true);
    } finally {
      setIsExporting(false);
    }
  };

  const handleDelete = async () => {
    setIsDeleting(true);
    setDeleteFailed(false);
    try {
      await deleteAccount();
      hardNavigate('/');
    } catch {
      setDeleteFailed(true);
    } finally {
      setIsDeleting(false);
    }
  };

  return (
    <div className="profile-section-stack">
      <section className="profile-section">
        <h2>{t('profile.sectionData')}</h2>
        <dl className="profile-fields">
          <div className="profile-field-row">
            <dt>{t('profile.totalStorage')}</dt>
            <dd>{totalBytes === undefined ? '—' : formatBytes(totalBytes)}</dd>
          </div>
        </dl>
      </section>

      <section className="profile-section">
        <h3>{t('profile.exportTitle')}</h3>
        <p className="panel-copy">{t('profile.exportHint')}</p>
        <p className="panel-copy">
          {lastExport
            ? t('profile.lastExported', { date: formatDateTime(lastExport.createdAt, language) })
            : t('profile.neverExported')}
        </p>
        <div className="profile-actions">
          <button
            type="button"
            className="action-button"
            onClick={() => void handleExport()}
            disabled={isExporting}
          >
            {isExporting ? t('profile.exporting') : t('profile.export')}
          </button>
        </div>
        {exportFailed && <p className="saved-document-card__warning" role="alert">{t('profile.exportFailed')}</p>}
      </section>

      <section className="profile-section">
        <h3>{t('profile.unsavedWork')}</h3>
        {snapshots.length > 0 ? (
          <ul className="documents-list">
            {snapshots.map((draft) => {
              const search = new URLSearchParams({
                recoverySource: draft.sourceKind,
                recoveryName: draft.documentName,
              });
              if (draft.documentId) search.set('recoveryDocumentId', draft.documentId);

              return (
                <li key={`${draft.sourceKind}:${draft.documentId ?? draft.documentName}`} className="saved-document-card">
                  <strong className="saved-document-card__name">{draft.documentName}</strong>
                  <span className="saved-document-card__meta">{formatDateTime(draft.savedAt, language)}</span>
                  <div className="profile-actions">
                    <Link className="action-button" to={`/app?${search.toString()}`}>
                      {t('profile.restoreInEditor')}
                    </Link>
                    <button
                      type="button"
                      className="action-button"
                      onClick={() => discardMutation.mutate(draft)}
                      disabled={discardMutation.isPending}
                    >
                      {t('profile.discardDraft')}
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="panel-copy">{t('profile.noUnsavedWork')}</p>
        )}
        {discardMutation.isError && <p className="saved-document-card__warning" role="alert">{t('profile.discardFailed')}</p>}
      </section>

      <section className="profile-section">
        <h3>{t('profile.deleteTitle')}</h3>
        <p className="panel-copy">{t('profile.deleteHint')}</p>
        {isConfirmingDelete ? (
          <div className="profile-actions">
            <p className="saved-document-card__warning" role="status">
              {t('profile.deleteConfirm')}
            </p>
            <button
              type="button"
              className="action-button"
              onClick={() => void handleDelete()}
              disabled={isDeleting}
            >
              {isDeleting ? t('profile.deleting') : t('profile.confirmDelete')}
            </button>
            <button
              type="button"
              className="action-button"
              onClick={() => { setIsConfirmingDelete(false); setDeleteFailed(false); }}
              disabled={isDeleting}
            >
              {t('profile.cancel')}
            </button>
          </div>
        ) : (
          <div className="profile-actions">
            <button
              type="button"
              className="action-button"
              onClick={() => setIsConfirmingDelete(true)}
            >
              {t('profile.deleteAccount')}
            </button>
          </div>
        )}
        {deleteFailed && <p className="saved-document-card__warning" role="alert">{t('profile.deleteFailed')}</p>}
      </section>
    </div>
  );
}

import { useEffect, useEffectEvent } from 'react';
import { useBlocker } from 'react-router';

import type { RecoveryCheckpointResult } from '../../hooks/useRecoveryDraft';
import { useTranslation } from '../../i18n';

export type EditorNavigationGuardProps = {
  isDirty: boolean;
  checkpointDraft: () => Promise<RecoveryCheckpointResult>;
};

export function EditorNavigationGuard({ isDirty, checkpointDraft }: EditorNavigationGuardProps) {
  const { t } = useTranslation();
  const blocker = useBlocker(({ currentLocation, nextLocation }) =>
    isDirty && currentLocation.pathname !== nextLocation.pathname,
  );
  const checkpoint = useEffectEvent(() => isDirty ? checkpointDraft() : 'saved');
  const canLeaveWithoutDraft = useEffectEvent(() =>
    !isDirty || window.confirm(t('app.recoveryNavigationFailed')),
  );

  useEffect(() => {
    if (blocker.state !== 'blocked') return;

    let active = true;
    const finishNavigation = async () => {
      let result = await checkpoint();
      while (active && result === 'retry') {
        result = await checkpoint();
      }
      if (!active) return;

      if (result === 'saved' || canLeaveWithoutDraft()) blocker.proceed();
      else blocker.reset();
    };

    void finishNavigation();
    return () => { active = false; };
  }, [blocker]);

  return null;
}

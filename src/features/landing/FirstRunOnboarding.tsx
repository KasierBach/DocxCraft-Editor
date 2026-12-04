import { useLayoutEffect, useRef, useState } from 'react';

import { useTranslation } from '../../i18n';

const STORAGE_KEY = 'docxcraft:onboarded';

const STEPS = [
  { titleKey: 'onboarding.openTitle', copyKey: 'onboarding.openCopy' },
  { titleKey: 'onboarding.navigateTitle', copyKey: 'onboarding.navigateCopy' },
  { titleKey: 'onboarding.safeTitle', copyKey: 'onboarding.safeCopy' },
];

export function FirstRunOnboarding() {
  const { t } = useTranslation();
  const [isActive, setIsActive] = useState(() => {
    try {
      return window.localStorage.getItem(STORAGE_KEY) !== 'done';
    } catch {
      return false;
    }
  });
  const [stepIndex, setStepIndex] = useState(0);
  const dialogRef = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!isActive || !dialog) return;
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
    return () => dialog.close?.();
  }, [isActive]);

  if (!isActive) return null;

  const step = STEPS[stepIndex];
  const isLastStep = stepIndex === STEPS.length - 1;

  const finish = () => {
    try {
      window.localStorage.setItem(STORAGE_KEY, 'done');
    } catch {
      // Storage unavailable: hide for this session only.
    }
    setIsActive(false);
  };

  return (
    <dialog
      ref={dialogRef}
      className="modal-content onboarding onboarding-dialog"
      aria-labelledby="onboarding-title"
      onCancel={(event) => {
        event.preventDefault();
        finish();
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key !== 'Tab') return;
        const [first, last] = event.currentTarget.querySelectorAll('button');
        if (document.activeElement !== (event.shiftKey ? first : last)) return;
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }}
    >
      <div className="modal-header">
        <h2 id="onboarding-title">{t('onboarding.title')}</h2>
      </div>
      <div className="modal-body">
        <p className="onboarding__step-count" aria-hidden="true">
          {stepIndex + 1} / {STEPS.length}
        </p>
        <h3 className="onboarding__title">{t(step.titleKey)}</h3>
        <p className="onboarding__copy">{t(step.copyKey)}</p>
      </div>
      <div className="modal-footer">
        <button type="button" className="action-button" onClick={finish}>
          {t('onboarding.skip')}
        </button>
        <button
          type="button"
          className="action-button action-button--primary"
          onClick={() => {
            if (isLastStep) {
              finish();
            } else {
              setStepIndex((index) => index + 1);
            }
          }}
        >
          {isLastStep ? t('onboarding.startEditing') : t('onboarding.next')}
        </button>
      </div>
    </dialog>
  );
}

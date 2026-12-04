import { lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Navigate, Route, Routes, useLocation, useNavigate } from 'react-router';

import { MISSING_SITE_PAGE, resolveSitePage, SITE_PAGES, SITE_PATHS as GATE_PATHS } from '../../../shared/sitePages';
import { useTranslation } from '../../i18n';
import { readAuthSession, type AuthProvider, type AuthSessionUser } from '../../lib/documentApi';
import { transferGuestRecoverySnapshots, type RecoveryScope } from '../../lib/recoveryStore';
import { ChangelogPage } from '../landing/ChangelogPage';
import { DocsPage } from '../landing/DocsPage';
import { LandingPage } from '../landing/LandingPage';
import { PrivacyPolicy } from '../landing/PrivacyPolicy';
import { TermsOfUse } from '../landing/TermsOfUse';
import { AuthGateContext, type AppPage } from './AuthGateContext';
import { LoginScreen } from './LoginScreen';
import { SignInPage } from './SignInPage';
import { SetupScreen } from './SetupScreen';

const DocumentsPage = lazy(() => import('../library/DocumentsPage').then((module) => ({ default: module.DocumentsPage })));
const ProfilePage = lazy(() => import('../profile/ProfilePage').then((module) => ({ default: module.ProfilePage })));

type AuthGateProps = {
  children: ReactNode;
};

/**
 * Reference pages open as an overlay over the editor, so the overlay is not in
 * the URL. Remembering it for the browser session means a reload lands back on
 * the page the reader was on instead of revealing the editor underneath.
 */
const OVERLAY_STORAGE_KEY = 'docxcraft:open-page';

const OVERLAY_PAGES: readonly AppPage[] = ['landing', 'docs', 'changelog', 'privacy', 'terms'];
const OVERLAY_CONTROLS = 'a[href], button, input, select, textarea, summary, [tabindex]';

function readStoredOverlayPage(): AppPage | null {
  try {
    const stored = window.sessionStorage.getItem(OVERLAY_STORAGE_KEY);
    return OVERLAY_PAGES.includes(stored as AppPage) ? (stored as AppPage) : null;
  } catch {
    return null;
  }
}

function storeOverlayPage(page: AppPage | null) {
  try {
    if (page) {
      window.sessionStorage.setItem(OVERLAY_STORAGE_KEY, page);
      return;
    }

    window.sessionStorage.removeItem(OVERLAY_STORAGE_KEY);
  } catch {
    // Storage can be unavailable; the overlay still works for this page view.
  }
}

/**
 * Owns the unauthenticated experience (passphrase gate) and routes the public
 * pages by URL: landing, docs, changelog, policies, sign-in, the documents
 * library, and the editor itself. A failed session check (API offline) falls
 * through to the app, which surfaces its own offline state.
 *
 * From inside the app, reference pages still open as an overlay so the editor,
 * the open document, and unsaved edits are never unmounted.
 */
export function AuthGate({ children }: AuthGateProps) {
  const { t } = useTranslation();
  const location = useLocation();
  const navigate = useNavigate();
  const [isChecking, setIsChecking] = useState(true);
  const [isAuthGated, setIsAuthGated] = useState(false);
  const [authenticated, setAuthenticated] = useState(true);
  const [needsSetup, setNeedsSetup] = useState(false);
  const [user, setUser] = useState<AuthSessionUser | null>(null);
  const [recoveryScope, setRecoveryScope] = useState<RecoveryScope>(null);
  const [providers, setProviders] = useState<AuthProvider[]>([]);
  const [overlayPage, setOverlayPage] = useState<AppPage | null>(readStoredOverlayPage);
  const overlayRef = useRef<HTMLDialogElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const page = resolveSitePage(location.pathname);
  const view = page === 'signup' ? 'signin' : page;
  const metadata = page ? SITE_PAGES[page] : MISSING_SITE_PAGE;
  const isPublic = metadata.indexable || !page;
  const overlayVisible = Boolean(overlayPage) && !isChecking && (!isAuthGated || authenticated) &&
    (view === 'app' || view === 'library' || view === 'settings');

  const loadSession = useCallback(() => {
    let cancelled = false;

    void readAuthSession()
      .then(async (session) => {
        if (cancelled) return;
        const sessionUser = session.user;
        if (sessionUser && !sessionUser.isAnonymous && session.recoveryGuestId) {
          await transferGuestRecoverySnapshots(`account:${session.recoveryGuestId}`, `account:${sessionUser.id}`)
            .catch(() => undefined); // The old copy remains available for a later retry.
        }
        if (cancelled) return;
        setIsAuthGated(session.authRequired);
        setNeedsSetup(session.needsSetup);
        setAuthenticated(!session.authRequired || session.authenticated);
        setUser(sessionUser ?? null);
        setRecoveryScope(sessionUser ? `account:${sessionUser.id}` : 'local');
        setProviders(session.providers ?? []);
      })
      .catch(() => {
        if (!cancelled) setAuthenticated(true);
      })
      .finally(() => {
        if (!cancelled) setIsChecking(false);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => loadSession(), [loadSession]);
  useEffect(() => {
    document.title = metadata.title;
    document.querySelector('meta[name="description"]')?.setAttribute('content', metadata.description);
    document.querySelector('meta[name="robots"]')?.setAttribute('content', metadata.indexable ? 'index, follow' : 'noindex, nofollow');
  }, [metadata]);

  const openPage = useCallback((page: AppPage) => {
    returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    storeOverlayPage(page);
    setOverlayPage(page);
  }, []);
  const closePage = useCallback(() => {
    storeOverlayPage(null);
    setOverlayPage(null);
  }, []);
  const openLibrary = useCallback(() => navigate(GATE_PATHS.library), [navigate]);
  const openSettings = useCallback(() => navigate(GATE_PATHS.settings), [navigate]);
  const openSignIn = useCallback(() => navigate(GATE_PATHS.signin), [navigate]);

  useLayoutEffect(() => {
    const dialog = overlayRef.current;
    if (!overlayVisible || !dialog) return;
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else {
      dialog.setAttribute('open', '');
      dialog.setAttribute('tabindex', '-1');
      dialog.focus();
    }

    return () => {
      if (typeof dialog.close === 'function') dialog.close();
      if (returnFocusRef.current?.isConnected) returnFocusRef.current.focus({ preventScroll: true });
    };
  }, [overlayVisible]);

  const isAnonymous = user?.isAnonymous ?? false;
  const contextValue = useMemo(
    () => ({ isAuthGated, openPage, closePage, openLibrary, openSettings, openSignIn, providers, isAnonymous, recoveryScope }),
    [closePage, isAnonymous, isAuthGated, openLibrary, openPage, openSettings, openSignIn, providers, recoveryScope],
  );

  const overlay = overlayPage ? (
    <dialog
      ref={overlayRef}
      className="app-overlay"
      aria-modal="true"
      aria-label="Information page"
      onCancel={(event) => {
        event.preventDefault();
        closePage();
      }}
      onKeyDown={(event) => {
        // Prevent shortcuts in the editor behind this modal from running.
        event.stopPropagation();
        if (event.key === 'Escape') {
          event.preventDefault();
          closePage();
          return;
        }
        if (event.key !== 'Tab') return;
        const controls = [...event.currentTarget.querySelectorAll<HTMLElement>(OVERLAY_CONTROLS)]
          .filter((control) => control.tabIndex >= 0 && !control.matches(':disabled') && control.getClientRects().length > 0);
        const end = event.shiftKey ? controls[0] : controls.at(-1);
        if (document.activeElement !== end) return;
        event.preventDefault();
        (event.shiftKey ? controls.at(-1) : controls[0])?.focus();
      }}
    >
      {overlayPage === 'landing' && (
        <LandingPage
          needsSetup={false}
          onPrimaryAction={closePage}
          onStartEditing={closePage}
          signInProviders={providers}
          onShowDocs={() => setOverlayPage('docs')}
          onShowChangelog={() => setOverlayPage('changelog')}
          onShowPrivacy={() => setOverlayPage('privacy')}
          onShowTerms={() => setOverlayPage('terms')}
        />
      )}
      {overlayPage === 'docs' && <DocsPage onBack={closePage} />}
      {overlayPage === 'changelog' && <ChangelogPage onBack={closePage} />}
      {overlayPage === 'privacy' && <PrivacyPolicy onBack={closePage} />}
      {overlayPage === 'terms' && <TermsOfUse onBack={closePage} />}
    </dialog>
  ) : null;

  if (isChecking && !isPublic) {
    return <div className="login-screen" aria-hidden="true" />;
  }

  if (isAuthGated && !authenticated && !isPublic) {
    const reload = () => {
      setIsChecking(true);
      loadSession();
    };

    return needsSetup ? (
      <SetupScreen onClaimed={reload} />
    ) : (
      <LoginScreen onAuthenticated={reload} onBack={() => navigate(GATE_PATHS.landing)} />
    );
  }

  if (view === 'app' || view === 'library' || view === 'settings') {
    return (
      <AuthGateContext.Provider key={recoveryScope ?? 'unverified'} value={contextValue}>
        {view === 'app' ? (
          children
        ) : view === 'library' ? (
          <DocumentsPage />
        ) : (
          // A nested Routes gives the profile rail real `:section` params from
          // the URL without moving the rest of the gate onto route elements.
          <Routes>
            <Route path={GATE_PATHS.settings} element={<ProfilePage />} />
            <Route path={`${GATE_PATHS.settings}/:section`} element={<ProfilePage />} />
          </Routes>
        )}
        {overlay}
      </AuthGateContext.Provider>
    );
  }

  switch (view) {
    case 'signin':
      return providers.length > 0 ? (
        <SignInPage providers={providers} onContinueAsGuest={() => navigate(GATE_PATHS.app)} />
      ) : (
        <Navigate to={GATE_PATHS.app} replace />
      );
    case 'setup':
      return <Navigate to={GATE_PATHS.app} replace />;
    case 'privacy':
      return <PrivacyPolicy onBack={() => navigate(GATE_PATHS.landing)} />;
    case 'terms':
      return <TermsOfUse onBack={() => navigate(GATE_PATHS.landing)} />;
    case 'docs':
      return <DocsPage onBack={() => navigate(GATE_PATHS.landing)} />;
    case 'changelog':
      return <ChangelogPage onBack={() => navigate(GATE_PATHS.landing)} />;
    case 'landing':
      return (
        <LandingPage
          needsSetup={needsSetup}
          onPrimaryAction={() => navigate(needsSetup ? GATE_PATHS.setup : GATE_PATHS.signin)}
          onStartEditing={() => navigate(GATE_PATHS.app)}
          signInProviders={providers}
          onShowDocs={() => navigate(GATE_PATHS.docs)}
          onShowChangelog={() => navigate(GATE_PATHS.changelog)}
          onShowPrivacy={() => navigate(GATE_PATHS.privacy)}
          onShowTerms={() => navigate(GATE_PATHS.terms)}
        />
      );
    default:
      return (
        <main className="policy-page">
          <article className="policy-card">
            <h1>{t('error.pageNotFound')}</h1>
            <button type="button" className="action-button" onClick={() => navigate(GATE_PATHS.landing)}>
              {t('error.backHome')}
            </button>
          </article>
        </main>
      );
  }
}

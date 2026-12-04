import { createContext, useContext } from 'react';

import type { AuthProvider } from '../../lib/documentApi';
import type { RecoveryScope } from '../../lib/recoveryStore';

/** Marketing and reference pages that can be opened over the running app. */
export type AppPage = 'landing' | 'docs' | 'changelog' | 'privacy' | 'terms';

export type AuthGateContextValue = {
  /** True when the instance requires a passphrase; false when auth is off. */
  isAuthGated: boolean;
  /** Opens a landing/docs/changelog page over the app without unmounting it. */
  openPage: (page: AppPage) => void;
  /** Closes the page overlay and returns to the editor. */
  closePage: () => void;
  /** Navigates to the documents library. */
  openLibrary: () => void;
  /** Navigates to account settings. */
  openSettings: () => void;
  /** Navigates to the hosted sign-in page. */
  openSignIn: () => void;
  /** Sign-in providers the server has configured. */
  providers: AuthProvider[];
  /** True while the visitor is on a guest workspace (hosted mode). */
  isAnonymous: boolean;
  /** Hosted drafts use the verified account or guest ID. Null waits for verification. */
  recoveryScope?: RecoveryScope;
};

export const AuthGateContext = createContext<AuthGateContextValue>({
  isAuthGated: false,
  openPage: () => undefined,
  closePage: () => undefined,
  openLibrary: () => undefined,
  openSettings: () => undefined,
  openSignIn: () => undefined,
  providers: [],
  isAnonymous: false,
  recoveryScope: 'local',
});

/** Lets the app (e.g. the header) know whether signing out is meaningful. */
export function useAuthGate() {
  return useContext(AuthGateContext);
}

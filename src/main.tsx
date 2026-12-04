import React, { lazy, Suspense } from 'react';
import ReactDOM from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createBrowserRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';

import './app.css';
import { AuthGate } from './features/auth/AuthGate';
import { EditorNavigationGuard } from './features/auth/EditorNavigationGuard';
import { ErrorBoundary } from './components/ErrorBoundary';
import { I18nProvider, useTranslation } from './i18n';

const App = lazy(() => import('./App'));

function EditorLoading() {
  const { t } = useTranslation();
  return <div className="login-screen" role="status" aria-busy="true">{t('profile.loading')}</div>;
}

const rootElement = document.getElementById('app');
if (!rootElement) {
  throw new Error('Root element #app is missing.');
}

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { staleTime: 30_000, retry: 1, refetchOnWindowFocus: false },
  },
});

const router = createBrowserRouter([{
  path: '*',
  element: (
    <I18nProvider>
      <ErrorBoundary>
        <QueryClientProvider client={queryClient}>
          <Suspense fallback={<EditorLoading />}>
            <AuthGate>
              <App NavigationGuard={EditorNavigationGuard} />
            </AuthGate>
          </Suspense>
        </QueryClientProvider>
      </ErrorBoundary>
    </I18nProvider>
  ),
}]);

ReactDOM.createRoot(rootElement).render(
  <React.StrictMode>
    <RouterProvider router={router} />
  </React.StrictMode>,
);

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('/sw.js');
  });
}

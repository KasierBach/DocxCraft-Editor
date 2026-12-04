import { API_ORIGIN } from './apiOrigin';
/**
 * Shared helpers for the hosted multi-user E2E suites: stub-provider sign-in
 * per browser context and owned-document cleanup (used by both
 * auth.hosted.spec.ts and ai-workflow.spec.ts).
 */
import type { APIRequestContext, BrowserContext } from '@playwright/test';

import { expect } from '@playwright/test';

import { createDocxFixture } from './documents';

const API_BASE = API_ORIGIN;
const SESSION_COOKIE = 'docxcraft_session';
const STATE_COOKIE = 'docx_oauth_state';

export { API_BASE };

function cookieFrom(responseHeaders: Array<{ name: string; value: string }>, name: string) {
  const match = responseHeaders.find((header) =>
    header.name.toLowerCase() === 'set-cookie' && header.value.startsWith(`${name}=`),
  );
  return match?.value.split(';')[0];
}

/**
 * Signs one browser context in as a fixed email through the hosted server's
 * stub provider: mint the guest session, take the OAuth state cookie from the
 * start redirect, then complete the callback. The session cookie lands in the
 * context's shared cookie jar, so pages opened in that context are signed in.
 */
export async function signIn(context: BrowserContext, email: string): Promise<void> {
  const guest = await context.request.get(`${API_BASE}/api/auth/session`);
  expect(guest.status()).toBe(200);
  const start = await context.request.get(`${API_BASE}/api/auth/github/start`, {
    maxRedirects: 0,
  });
  expect(start.status()).toBe(302);
  const stateCookie = cookieFrom(start.headersArray(), STATE_COOKIE);
  expect(stateCookie).toBeDefined();
  const callback = await context.request.get(
    `${API_BASE}/api/auth/github/callback?code=stub&state=stub-state&email=${encodeURIComponent(email)}`,
    { maxRedirects: 0 },
  );
  expect(callback.status()).toBe(302);
  expect(cookieFrom(callback.headersArray(), SESSION_COOKIE)).toBeDefined();
  const signedIn = await context.request.get(`${API_BASE}/api/auth/session`);
  expect(signedIn.status()).toBe(200);
  expect(await signedIn.json()).toMatchObject({ authenticated: true, user: { email, isAnonymous: false } });
}

export async function createDocument(
  context: BrowserContext,
  name: string,
  content: string,
): Promise<{ id: string; name: string }> {
  const response = await context.request.post(`${API_BASE}/api/documents`, {
    headers: {
      'content-type': 'application/octet-stream',
      'x-document-name': encodeURIComponent(name),
    },
    data: await createDocxFixture(content),
  });
  expect(response.status()).toBe(201);
  return response.json();
}

/** Deletes and purges owned documents while the contexts are still open. */
export async function purgeOwned(context: BrowserContext, ids: Iterable<string>): Promise<void> {
  const failures: Error[] = [];
  for (const id of ids) {
    try {
      const deleted = await context.request.delete(`${API_BASE}/api/documents/${id}`);
      expect(deleted.status(), `Failed to delete owned document ${id}`).toBe(204);
      const purged = await context.request.delete(`${API_BASE}/api/documents/${id}/purge`);
      expect(purged.status(), `Failed to purge owned document ${id}`).toBe(204);
    } catch (error) {
      failures.push(error instanceof Error ? error : new Error(String(error)));
    }
  }
  if (failures.length) throw new AggregateError(failures, 'Owned-document cleanup failed.');
}

export type { APIRequestContext };

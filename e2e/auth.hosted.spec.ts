import { randomUUID } from 'node:crypto';

import type { Browser, BrowserContext, Page, Request, TestInfo } from '@playwright/test';
import JSZip from 'jszip';

import { WEB_ORIGIN } from './fixtures/apiOrigin';
import { expect, test } from './fixtures/browser';
import { createDocxFixture, openSavedDocument } from './fixtures/documents';
import { API_BASE, createDocument, purgeOwned, signIn } from './fixtures/hosted-auth';
import type { SavedDocumentSummary, SavedDocumentVersionSummary } from '../shared/types';

const openedContexts = new Set<BrowserContext>();

/** Fresh contexts need explicit origin/options because they bypass the default fixture. */
async function newSeededContext(browser: Browser, testInfo: TestInfo): Promise<BrowserContext> {
  const context = await browser.newContext({
    baseURL: WEB_ORIGIN,
    ...(testInfo.project.use.viewport ? { viewport: testInfo.project.use.viewport } : {}),
  });
  openedContexts.add(context);
  await context.addInitScript((appOrigin) => {
    if (window !== window.top || location.origin !== appOrigin) return;
    if (localStorage.getItem('docxcraft:onboarded') === null) {
      localStorage.setItem('docxcraft:onboarded', 'done');
    }
  }, WEB_ORIGIN);
  return context;
}

async function shareDocument(
  context: BrowserContext,
  documentId: string,
  email: string,
  role: 'viewer' | 'editor',
): Promise<void> {
  const response = await context.request.post(
    `${API_BASE}/api/workspace/documents/${documentId}/shares`,
    { data: { email, role } },
  );
  expect(response.status()).toBe(200);
}

/** Extracts the persisted word/document.xml text through JSZip. */
async function persistedText(context: BrowserContext, documentId: string): Promise<string> {
  const response = await context.request.get(`${API_BASE}/api/documents/${documentId}/content`);
  expect(response.status()).toBe(200);
  const zip = await JSZip.loadAsync(await response.body());
  const text = zip.file('word/document.xml');
  expect(text).toBeDefined();
  return (await text!.async('string')).replace(/<[^>]+>/g, '');
}

async function documentXml(bytes: Buffer) {
  const zip = await JSZip.loadAsync(bytes);
  const document = zip.file('word/document.xml');
  expect(document).not.toBeNull();
  return document!.async('string');
}

/** Read the backing ProseMirror input, not the separately painted page copy. */
async function typeIntoEditor(page: Page, text: string): Promise<void> {
  const paragraph = page.locator('.paged-editor__pages .layout-paragraph').first();
  await expect(paragraph).toBeVisible();
  await paragraph.click();
  const editor = page.locator('.paged-editor__hidden-pm .ProseMirror[contenteditable="true"]');
  await expect(editor).toBeFocused();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.insertText(text);
  await expect(editor).toContainText(text);
  await expect(page.locator('.save-status--dirty')).toBeVisible();
}

async function makeHostedRecoveryDraft(page: Page, text: string) {
  const [session] = await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === '/api/auth/session' &&
      response.request().method() === 'GET', { timeout: 15_000 }),
    page.goto('/app'),
  ]);
  expect(session.status(), 'The hosted recovery flow requires a verified session before editing.').toBe(200);
  await typeIntoEditor(page, text);
  await page.getByRole('button', { name: 'More actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Settings', exact: true }).click();
  await expect(page).toHaveURL(/\/settings(?:[/?#]|$)/);
  await page.getByRole('link', { name: 'Data', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Restore in the editor', exact: true })).toHaveCount(1);
}

async function restoreHostedDraft(page: Page, text: string) {
  await page.getByRole('link', { name: 'Restore in the editor', exact: true }).click();
  const recovery = page.locator('.panel').filter({
    has: page.getByRole('heading', { name: 'Recovery draft', exact: true }),
  });
  await recovery.getByRole('button', { name: 'Restore', exact: true }).click();
  await expect(page.locator('.ProseMirror[contenteditable="true"]').first()).toContainText(text);
}

test('hosted recovery isolates two accounts in one browser with the same draft name', async ({ page, context }) => {
  const owner = `draft-owner-${randomUUID()}@example.com`;
  const other = `draft-other-${randomUUID()}@example.com`;
  await signIn(context, owner);
  await page.goto('/settings/data');
  await page.evaluate(async (bytes) => {
    const modulePath = '/src/lib/recoveryStore.ts';
    const recovery: typeof import('../src/lib/recoveryStore') = await import(modulePath);
    await recovery.saveRecoverySnapshot({
      sourceKind: 'local-file', documentId: null, documentName: 'Legacy without owner.docx',
      activeParaId: null, savedAt: new Date().toISOString(), buffer: new Uint8Array(bytes).buffer,
    });
  }, Array.from(await createDocxFixture('Unattributed legacy draft')));
  const mine = 'Nội dung nháp của tài khoản thứ nhất';
  await makeHostedRecoveryDraft(page, mine);
  const restoreLink = page.getByRole('link', { name: 'Restore in the editor', exact: true });
  await expect(page.getByText('Legacy without owner.docx')).toHaveCount(0);
  const recoveryUrl = await restoreLink.getAttribute('href');
  expect(recoveryUrl).toBeTruthy();

  expect((await context.request.post(`${API_BASE}/api/auth/logout`)).status()).toBe(204);
  await signIn(context, other);
  await page.reload();
  await expect(page.getByText('No unsaved work is stored in this browser.')).toBeVisible();
  await page.goto(recoveryUrl!);
  await expect(page.locator('.ProseMirror').first()).toContainText('Docx Editor Scroll Demo');
  await expect(page.getByRole('heading', { name: 'Recovery draft', exact: true })).toHaveCount(0);
  await makeHostedRecoveryDraft(page, 'Nội dung nháp của tài khoản thứ hai');

  expect((await context.request.post(`${API_BASE}/api/auth/logout`)).status()).toBe(204);
  await signIn(context, owner);
  await page.reload();
  await restoreHostedDraft(page, mine);
  await expect(page.locator('.ProseMirror').first()).not.toContainText('Nội dung nháp của tài khoản thứ hai');
});

test('hosted recovery moves the browser draft to the account that upgrades the guest', async ({ page, context }) => {
  const text = 'Văn bản chưa lưu của khách khi đăng nhập';
  await makeHostedRecoveryDraft(page, text);
  const guest = await (await context.request.get(`${API_BASE}/api/auth/session`)).json();
  expect(guest.user.isAnonymous).toBe(true);
  await signIn(context, `draft-upgrade-${randomUUID()}@example.com`);
  const upgraded = await (await context.request.get(`${API_BASE}/api/auth/session`)).json();
  expect(upgraded.recoveryGuestId).toBe(guest.user.id);

  await page.reload();
  await restoreHostedDraft(page, text);
  expect(await page.evaluate(async (guestId) => {
    const modulePath = '/src/lib/recoveryStore.ts';
    const recovery: typeof import('../src/lib/recoveryStore') = await import(modulePath);
    return (await recovery.listRecoverySnapshots(`account:${guestId}`)).length;
  }, guest.user.id)).toBe(0);
});

test.describe('hosted multi-user', () => {
  const ownedIds = new Map<string, { context: BrowserContext; id: string }>();

  /** Attempts every owned cleanup before closing all of this test's contexts. */
  async function cleanupOwned(): Promise<void> {
    const failures: Error[] = [];
    for (const [, { context, id }] of ownedIds) {
      try {
        await purgeOwned(context, [id]);
      } catch (error) {
        failures.push(error instanceof Error ? error : new Error(String(error)));
      }
    }
    ownedIds.clear();
    const closed = await Promise.allSettled([...openedContexts].map((context) => context.close()));
    openedContexts.clear();
    for (const result of closed) {
      if (result.status === 'rejected') failures.push(result.reason instanceof Error ? result.reason : new Error(String(result.reason)));
    }
    if (failures.length) throw new AggregateError(failures, 'Hosted journey cleanup failed.');
  }

  test.afterEach(async () => {
    await cleanupOwned();
  });

  // Native input, each outgoing save and its completed response are checked
  // together: a timestamp alone can belong to an earlier autosave.
  test('owner shares an editor role and the editor saves through the real SDK', async ({
    browser,
  }, testInfo) => {
    const runId = randomUUID();
    const ownerContext = await newSeededContext(browser, testInfo);
    const editorContext = await newSeededContext(browser, testInfo);
    const ownerEmail = `owner-${runId}@hosted.test`;
    const editorEmail = `editor-${runId}@hosted.test`;
    const originalText = `Original text ${runId}`;
    const editText = ` Edited by editor ${runId}`;
    const expectedText = originalText + editText;
    const observedPuts: Request[] = [];
    let editorPage: Page | undefined;
    let observe: ((request: Request) => void) | undefined;
    try {
      await signIn(ownerContext, ownerEmail);
      await signIn(editorContext, editorEmail);
      const document = await createDocument(ownerContext, 'Shared editor.docx', originalText);
      ownedIds.set(document.id, { context: ownerContext, id: document.id });
      await shareDocument(ownerContext, document.id, editorEmail, 'editor');
      const baseline = await ownerContext.request.get(`${API_BASE}/api/documents/${document.id}/versions`);
      expect(baseline.status()).toBe(200);
      const originalVersions = await baseline.json() as SavedDocumentVersionSummary[];
      expect(originalVersions).toHaveLength(1);
      const initialContent = await ownerContext.request.get(`${API_BASE}/api/documents/${document.id}/content`);
      expect(initialContent.status()).toBe(200);
      const initialBytes = await initialContent.body();

      editorPage = await editorContext.newPage();
      await openSavedDocument(editorPage, document, originalText);
      const isTargetSave = (request: Request) => request.method() === 'PUT' && new URL(request.url()).pathname === `/api/documents/${document.id}`;
      observe = (request: Request) => { if (isTargetSave(request)) observedPuts.push(request); };
      editorPage.on('request', observe);
      const firstPut = editorPage.waitForRequest(isTargetSave);
      await typeIntoEditor(editorPage, editText);
      const editor = editorPage.locator('.paged-editor__hidden-pm .ProseMirror[contenteditable="true"]');
      await expect(editor).toHaveText(expectedText);
      // If autosave already persisted these edits, Save can legitimately skip
      // a duplicate write. Inspect the resulting request and version either way.
      await editorPage.getByRole('button', { name: 'Save', exact: true }).click();
      const first = await firstPut;
      const inspectSave = async (request: Request, index: number) => {
        const bytes = request.postDataBuffer();
        expect(bytes).not.toBeNull();
        await testInfo.attach(`save-${index}-request.docx`, { body: bytes!, contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
        const sentText = (await documentXml(bytes!)).replace(/<[^>]+>/g, '');
        expect(sentText, `Outgoing save ${index} must contain the one-shot native edit`).toBe(expectedText);
        const response = await request.response();
        expect(response).not.toBeNull();
        expect(await response!.finished()).toBeNull();
        expect(response!.status()).toBe(200);
        const summary = await response!.json() as SavedDocumentSummary;
        expect(summary.id).toBe(document.id);
        expect(summary.revision).toBeGreaterThan(1);
        expect(summary.sizeInBytes).toBe(bytes!.byteLength);
        await testInfo.attach(`save-${index}-summary.json`, { body: Buffer.from(JSON.stringify({ summary, ifMatch: request.headers()['if-match'], sentText })), contentType: 'application/json' });
        return { bytes: bytes!, summary };
      };
      let saved = await inspectSave(first, 1);
      await expect(editorPage.locator('.save-status--dirty')).toHaveCount(0);
      await expect(editorPage.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
      expect(observedPuts[0]).toBe(first);
      // Any autosave/manual follow-up must keep the same edit, not restore the original bytes.
      for (let index = 1; index < observedPuts.length; index += 1) saved = await inspectSave(observedPuts[index]!, index + 1);
      const inspectedSaves = observedPuts.length;
      const ownerContent = await ownerContext.request.get(`${API_BASE}/api/documents/${document.id}/content`);
      const editorContent = await editorContext.request.get(`${API_BASE}/api/documents/${document.id}/content`);
      expect(ownerContent.status()).toBe(200);
      expect(editorContent.status()).toBe(200);
      expect(await ownerContent.body()).toEqual(saved.bytes);
      expect(await editorContent.body()).toEqual(saved.bytes);
      const ownerList = await ownerContext.request.get(`${API_BASE}/api/documents`);
      expect(ownerList.status()).toBe(200);
      expect((await ownerList.json() as SavedDocumentSummary[]).find((item) => item.id === document.id)?.revision).toBe(saved.summary.revision);
      const versionsResponse = await ownerContext.request.get(`${API_BASE}/api/documents/${document.id}/versions`);
      expect(versionsResponse.status()).toBe(200);
      const versions = await versionsResponse.json() as SavedDocumentVersionSummary[];
      expect(versions).toHaveLength(1 + inspectedSaves);
      expect(observedPuts).toHaveLength(inspectedSaves);
      const originalVersion = versions.find((version) => version.id === originalVersions[0]?.id);
      expect(originalVersion).toBeDefined();
      const original = await ownerContext.request.get(`${API_BASE}/api/documents/${document.id}/versions/${originalVersion!.id}/content`);
      const latest = await ownerContext.request.get(`${API_BASE}/api/documents/${document.id}/versions/${versions[0]!.id}/content`);
      expect(original.status()).toBe(200);
      expect(latest.status()).toBe(200);
      expect(await original.body()).toEqual(initialBytes);
      expect(await latest.body()).toEqual(saved.bytes);
      const reopened = await ownerContext.newPage();
      await openSavedDocument(reopened, document, expectedText);
      await expect(reopened.locator('.paged-editor__hidden-pm .ProseMirror[contenteditable="true"]')).toHaveText(expectedText);
      await expect(editor).toHaveText(expectedText);
      expect(observedPuts).toHaveLength(inspectedSaves);
    } finally {
      if (editorPage && observe) editorPage.off('request', observe);
      try {
        await testInfo.attach('observed-saves.json', { body: Buffer.from(JSON.stringify(observedPuts.map((request) => ({ url: request.url(), method: request.method(), ifMatch: request.headers()['if-match'], bytes: request.postDataBuffer()?.byteLength })))), contentType: 'application/json' });
      } finally {
        await cleanupOwned();
      }
    }
  });

  test('hosted autosave acknowledgement preserves later edits in the next save buffer', async ({ browser }, testInfo) => {
    const runId = randomUUID();
    const ownerContext = await newSeededContext(browser, testInfo);
    const editorContext = await newSeededContext(browser, testInfo);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let firstReceived!: () => void;
    const received = new Promise<void>((resolve) => { firstReceived = resolve; });
    const observedPuts: Request[] = [];
    const originalText = `Original ${runId}`;
    const firstEdit = ' Edit';
    const laterEdit = 'ed by editor';
    const partialText = originalText + firstEdit;
    const expectedText = partialText + laterEdit;
    let editorPage: Page | undefined;
    try {
      const ownerEmail = `owner-race-${runId}@hosted.test`;
      const editorEmail = `editor-race-${runId}@hosted.test`;
      await signIn(ownerContext, ownerEmail);
      await signIn(editorContext, editorEmail);
      const document = await createDocument(ownerContext, 'Shared autosave race.docx', originalText);
      ownedIds.set(document.id, { context: ownerContext, id: document.id });
      await shareDocument(ownerContext, document.id, editorEmail, 'editor');
      editorPage = await editorContext.newPage();
      await openSavedDocument(editorPage, document, originalText);
      await editorPage.route(`**/api/documents/${document.id}`, async (route) => {
        if (route.request().method() !== 'PUT') return route.continue();
        const request = route.request();
        observedPuts.push(request);
        const bytes = request.postDataBuffer();
        expect(bytes).not.toBeNull();
        await testInfo.attach(`autosave-race-${observedPuts.length}-request.docx`, { body: bytes!, contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
        if (observedPuts.length === 1) {
          expect((await documentXml(bytes!)).replace(/<[^>]+>/g, '')).toBe(partialText);
          const response = await route.fetch();
          expect(response.status()).toBe(200);
          expect((await response.json() as SavedDocumentSummary).revision).toBe(2);
          firstReceived();
          await held;
          return route.fulfill({ response });
        }
        expect((await documentXml(bytes!)).replace(/<[^>]+>/g, ''), 'A later save must keep edits made after the autosave exported its buffer').toBe(expectedText);
        await route.continue();
      });
      // Let the real debounce start A; only its acknowledgement is held.
      await typeIntoEditor(editorPage, firstEdit);
      await received;
      const committed = await ownerContext.request.get(`${API_BASE}/api/documents/${document.id}/content`);
      expect(committed.status()).toBe(200);
      expect((await documentXml(await committed.body())).replace(/<[^>]+>/g, '')).toBe(partialText);
      await typeIntoEditor(editorPage, laterEdit);
      const editor = editorPage.locator('.paged-editor__hidden-pm .ProseMirror[contenteditable="true"]');
      await expect(editor).toHaveText(expectedText);
      release();
      await expect(editorPage.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
      await expect(editorPage.locator('.save-status--dirty')).toBeVisible();
      const nextSaved = editorPage.waitForResponse((response) =>
        response.request().method() === 'PUT' && response.request() !== observedPuts[0] &&
        new URL(response.url()).pathname === `/api/documents/${document.id}`,
      );
      await editorPage.keyboard.press('ControlOrMeta+s');
      const next = await nextSaved;
      expect(next.status()).toBe(200);
      expect(await next.finished()).toBeNull();
      await expect(editorPage.locator('.save-status--dirty')).toHaveCount(0);
      const latest = await ownerContext.request.get(`${API_BASE}/api/documents/${document.id}/content`);
      expect(latest.status()).toBe(200);
      expect((await documentXml(await latest.body())).replace(/<[^>]+>/g, '')).toBe(expectedText);
      const reopened = await ownerContext.newPage();
      await openSavedDocument(reopened, document, expectedText);
      await expect(editor).toHaveText(expectedText);
    } finally {
      release();
      await cleanupOwned();
    }
  });

  test('viewer reads a shared document but cannot persist changes', async ({ browser }, testInfo) => {
    const runId = randomUUID().slice(0, 8);
    const ownerContext = await newSeededContext(browser, testInfo);
    const viewerContext = await newSeededContext(browser, testInfo);
    try {
      const ownerEmail = `owner-${runId}@hosted.test`;
      const viewerEmail = `viewer-${runId}@hosted.test`;
      await signIn(ownerContext, ownerEmail);
      await signIn(viewerContext, viewerEmail);

      const document = await createDocument(ownerContext, 'Shared viewer.docx', 'Read only text');
      ownedIds.set(document.id, { context: ownerContext, id: document.id });
      await shareDocument(ownerContext, document.id, viewerEmail, 'viewer');

      const viewerPage: Page = await viewerContext.newPage();
      await viewerPage.goto(`/app?source=saved&documentId=${document.id}`);
      await expect(viewerPage.getByRole('textbox', { name: 'Document name', exact: true })).toHaveValue(
        'Shared viewer.docx',
      );
      await expect(viewerPage.locator('.ProseMirror').first()).toContainText('Read only text');

      // The client does not model share roles yet: verify the attempted write
      // is rejected, rather than counting unchanged bytes before any PUT ends.
      const versionsBefore = await ownerContext.request.get(`${API_BASE}/api/documents/${document.id}/versions`);
      expect(versionsBefore.status()).toBe(200);
      const baselineVersions = await versionsBefore.json() as SavedDocumentVersionSummary[];
      const original = await ownerContext.request.get(`${API_BASE}/api/documents/${document.id}/content`);
      expect(original.status()).toBe(200);
      const originalBytes = await original.body();
      const attempted = viewerPage.waitForRequest((request) =>
        request.method() === 'PUT' && new URL(request.url()).pathname === `/api/documents/${document.id}`,
      );
      await typeIntoEditor(viewerPage, 'Viewer attempt');
      await viewerPage.getByRole('button', { name: 'Save', exact: true }).click();
      const request = await attempted;
      const attemptedBytes = request.postDataBuffer();
      expect(attemptedBytes).not.toBeNull();
      expect((await documentXml(attemptedBytes!)).replace(/<[^>]+>/g, '')).toContain('Viewer attempt');
      const rejected = await request.response();
      expect(rejected).not.toBeNull();
      expect(rejected!.status()).toBe(404);
      expect(await rejected!.finished()).toBeNull();
      await expect(viewerPage.getByRole('alert')).toContainText('Document not found.');
      const after = await ownerContext.request.get(`${API_BASE}/api/documents/${document.id}/content`);
      expect(after.status()).toBe(200);
      expect(await after.body()).toEqual(originalBytes);
      const versionsAfter = await ownerContext.request.get(`${API_BASE}/api/documents/${document.id}/versions`);
      expect(versionsAfter.status()).toBe(200);
      expect(await versionsAfter.json()).toEqual(baselineVersions);
    } finally {
      await cleanupOwned();
    }
  });

  test('revoking the share stops an already-open editor from persisting', async ({ browser }, testInfo) => {
    const runId = randomUUID().slice(0, 8);
    const ownerContext = await newSeededContext(browser, testInfo);
    const editorContext = await newSeededContext(browser, testInfo);
    try {
      const ownerEmail = `owner-${runId}@hosted.test`;
      const editorEmail = `editor-${runId}@hosted.test`;
      await signIn(ownerContext, ownerEmail);
      await signIn(editorContext, editorEmail);

      const document = await createDocument(ownerContext, 'Revoked editor.docx', 'First text');
      ownedIds.set(document.id, { context: ownerContext, id: document.id });
      const shareResponse = await ownerContext.request.post(
        `${API_BASE}/api/workspace/documents/${document.id}/shares`,
        { data: { email: editorEmail, role: 'editor' } },
      );
      expect(shareResponse.status()).toBe(200);
      const share = (await shareResponse.json()) as { id: string };

      const editorPage: Page = await editorContext.newPage();
      await editorPage.goto(`/app?source=saved&documentId=${document.id}`);
      await expect(editorPage.getByRole('textbox', { name: 'Document name', exact: true })).toHaveValue(
        'Revoked editor.docx',
      );

      // The editor saves successfully while the share exists.
      await typeIntoEditor(editorPage, 'Saved before revoke');
      await editorPage.getByRole('button', { name: /^save$/i }).click();
      await expect(editorPage.getByText(/saved at/i)).toBeVisible();
      await expect
        .poll(() => persistedText(ownerContext, document.id), { timeout: 15_000 })
        .toContain('Saved before revoke');

      // Revoking takes effect for the very next request, even for the
      // recipient that already has the document open.
      const revoke = await ownerContext.request.delete(
        `${API_BASE}/api/workspace/documents/${document.id}/shares/${share.id}`,
      );
      expect(revoke.status()).toBe(204);

      // A reload of the still-open recipient now fails its deep-link open and
      // falls back to the sample: the revoked role is enforced in the UI path.
      await editorPage.reload();
      await expect(editorPage.getByRole('textbox', { name: 'Document name', exact: true })).toHaveValue(
        /Built-in sample/i,
      );

      // Direct HTTP witness: the revoked recipient cannot persist.
      const direct = await editorContext.request.put(`${API_BASE}/api/documents/${document.id}`, {
        headers: {
          'content-type': 'application/octet-stream',
          'x-document-name': encodeURIComponent('Revoked editor.docx'),
        },
        data: await createDocxFixture('Direct attempt'),
      });
      expect(direct.status()).toBe(404);

      await expect
        .poll(() => persistedText(ownerContext, document.id), { timeout: 15_000 })
        .toContain('Saved before revoke');
      expect(await persistedText(ownerContext, document.id)).not.toContain('Direct attempt');
    } finally {
      await cleanupOwned();
    }
  });

  test('a stranger cannot open a shared document by deep link', async ({ browser }, testInfo) => {
    const runId = randomUUID().slice(0, 8);
    const ownerContext = await newSeededContext(browser, testInfo);
    const strangerContext = await newSeededContext(browser, testInfo);
    try {
      const ownerEmail = `owner-${runId}@hosted.test`;
      const strangerEmail = `stranger-${runId}@hosted.test`;
      await signIn(ownerContext, ownerEmail);
      await signIn(strangerContext, strangerEmail);

      const document = await createDocument(ownerContext, 'Private.docx', 'Owner secret');
      ownedIds.set(document.id, { context: ownerContext, id: document.id });

      const strangerPage: Page = await strangerContext.newPage();
      await strangerPage.goto(`/app?source=saved&documentId=${document.id}`);
      // The failed open falls back to the built-in sample (the failure toast
      // auto-dismisses within four seconds, so the durable state is asserted).
      await expect(strangerPage.getByRole('textbox', { name: 'Document name', exact: true })).toHaveValue(
        /Built-in sample/i,
      );
      await expect(strangerPage.locator('.ProseMirror')).toContainText(/built-in|sample/i);
      await expect(strangerPage.locator('body')).not.toContainText('Owner secret');
    } finally {
      await cleanupOwned();
    }
  });

  // Keep the request fixture referenced so the context-level request type is
  // exercised the same way other suites use it (no-op guard).
  test('the hosted API requires a session for workspace listing', async ({ request }) => {
    const response = await request.get(`${API_BASE}/api/workspace/documents`);
    expect(response.status()).toBe(401);
  });
});

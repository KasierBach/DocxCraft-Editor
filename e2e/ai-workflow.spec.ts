import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import type { APIRequestContext, Locator, Page } from '@playwright/test';
import JSZip from 'jszip';

import { expect, test } from './fixtures/browser';
import { API_BASE, createDocument, purgeOwned, signIn } from './fixtures/hosted-auth';
import { openSavedDocument } from './fixtures/documents';

const AI_STUB = 'http://127.0.0.1:4199';
const STUB_MODEL = 'stub-model';
const SELECTED_PHRASE = 'Original phrase';
const ORIGINAL_TEXT = `${SELECTED_PHRASE} stays intact.`;
const REWRITE_TEXT = 'Rewritten phrase';

// The AI panel journey exercises the real gateway against the hosted server's
// local SSE stub; it runs on chromium like the other panel-driven suites.
test.skip(({ browserName }) => browserName !== 'chromium', 'AI panel journey runs on chromium');

test.describe('AI workflow through the hosted gateway', () => {
  const ownedIds = new Set<string>();
  const controlledModels = new Set<string>();

  test.afterEach(async ({ context }) => {
    const failures: Error[] = [];
    for (const model of controlledModels) {
      try {
        const released = await context.request.post(`${AI_STUB}/_e2e/streams/${model}/release`);
        expect(released.status()).toBe(200);
        const removed = await context.request.delete(`${AI_STUB}/_e2e/streams/${model}`);
        expect(removed.status()).toBe(204);
      } catch (error) {
        failures.push(error instanceof Error ? error : new Error(String(error)));
      }
    }
    controlledModels.clear();
    try {
      await purgeOwned(context, ownedIds);
    } catch (error) {
      failures.push(error instanceof Error ? error : new Error(String(error)));
    }
    ownedIds.clear();
    if (failures.length) throw new AggregateError(failures, 'AI journey cleanup failed.');
  });

  async function enableAi(context: { request: APIRequestContext }) {
    const response = await context.request.patch(`${API_BASE}/api/ai/settings`, {
      data: { enabled: true, provider: 'openai-compatible', model: STUB_MODEL, baseUrl: null },
    });
    expect(response.status()).toBe(200);
  }

  async function showAssistant(page: Page) {
    await page.getByRole('button', { name: 'More actions' }).click();
    await page.getByRole('menuitem', { name: 'AI assistant' }).click();
    await expect(page.getByRole('region', { name: 'AI assistant' })).toBeVisible();
  }

  async function openAssistant(page: Page) {
    await page.goto('/app');
    await expect(page.getByRole('textbox', { name: 'Document name', exact: true })).toBeVisible();
    await showAssistant(page);
  }

  async function prepareSelection(page: Page, length = SELECTED_PHRASE.length) {
    const text = page.locator('.paged-editor__pages .layout-paragraph').filter({ hasText: ORIGINAL_TEXT }).first();
    await expect(text).toBeVisible();
    await text.click();
    const editor = page.locator('.paged-editor__hidden-pm .ProseMirror[contenteditable="true"]');
    await expect(editor).toBeFocused();
    await page.keyboard.press('ControlOrMeta+Home');
    for (let index = 0; index < length; index += 1) await page.keyboard.press('Shift+ArrowRight');
    return editor;
  }

  async function prepareControlledRewrite(request: APIRequestContext) {
    const model = STUB_MODEL;
    const prepared = await request.post(`${AI_STUB}/_e2e/streams/${model}`, { data: { answer: REWRITE_TEXT } });
    expect(prepared.status()).toBe(201);
    controlledModels.add(model);
    await enableAi({ request });
    return model;
  }

  async function releaseRewrite(request: APIRequestContext, model: string) {
    const response = await request.post(`${AI_STUB}/_e2e/streams/${model}/release`);
    expect(response.status()).toBe(200);
  }

  async function streamStatus(request: APIRequestContext, model: string) {
    const response = await request.get(`${AI_STUB}/_e2e/streams/${model}`);
    expect(response.status()).toBe(200);
    return response.json() as Promise<{ started: boolean; prefixSent: boolean; released: boolean; finished: boolean; disconnected: boolean }>;
  }

  async function startSelectedRewrite(page: Page, model: string) {
    await expect(page.getByRole('button', { name: 'Rewrite selection', exact: true })).toBeEnabled();
    const requested = page.waitForRequest((request) =>
      request.method() === 'POST' && new URL(request.url()).pathname === '/api/ai/chat',
    );
    await page.getByRole('button', { name: 'Rewrite selection', exact: true }).click();
    const request = await requested;
    expect(request.postDataJSON()).toMatchObject({ context: { selection: SELECTED_PHRASE, paragraph: ORIGINAL_TEXT } });
    await expect(page.getByRole('region', { name: 'AI assistant' }).getByText(REWRITE_TEXT.slice(0, 4), { exact: true })).toBeVisible();
    expect(await streamStatus(page.context().request, model)).toMatchObject({ started: true, prefixSent: true, released: false, finished: false });
    await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeVisible();
  }

  async function expectRevision(editor: Locator) {
    await expect(editor.locator('.docx-deletion[data-revision-id]')).toHaveText(SELECTED_PHRASE);
    await expect(editor.locator('.docx-insertion[data-revision-id]')).toHaveText(REWRITE_TEXT);
    await expect(editor).toContainText(' stays intact.');
  }

  async function exportedDocumentXml(page: Page) {
    const downloading = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Export', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Export .docx', exact: true }).click();
    const download = await downloading;
    const path = await download.path();
    expect(path).not.toBeNull();
    const zip = await JSZip.loadAsync(await readFile(path!));
    const document = zip.file('word/document.xml');
    expect(document).not.toBeNull();
    return document!.async('string');
  }

  async function expectRevisionXml(page: Page) {
    const xml = await exportedDocumentXml(page);
    const inserted = (xml.match(/<w:ins\b[^>]*>[\s\S]*?<\/w:ins>/g) ?? []).join('');
    const deleted = (xml.match(/<w:del\b[^>]*>[\s\S]*?<\/w:del>/g) ?? []).join('');
    expect(inserted).toContain(REWRITE_TEXT);
    expect(deleted).toContain(SELECTED_PHRASE);
    expect(xml).toContain(' stays intact.');
  }

  test('provider fixture rejects non-object JSON without interrupting later streams', async ({ context }) => {
    const model = `e2e-${randomUUID()}`;
    for (const body of [null, [], 'not an object']) {
      const response = await context.request.post(`${AI_STUB}/_e2e/streams/${model}`, {
        headers: { 'content-type': 'application/json' },
        data: JSON.stringify(body),
      });
      expect(response.status()).toBe(400);
      expect(await response.json()).toMatchObject({ message: 'Invalid fixture request.' });
    }
    const prepared = await context.request.post(`${AI_STUB}/_e2e/streams/${model}`, { data: { answer: REWRITE_TEXT } });
    expect(prepared.status()).toBe(201);
    controlledModels.add(model);
    expect(await streamStatus(context.request, model)).toMatchObject({ started: false, finished: false });
  });

  test('native AI selection produces a tracked rewrite that Reject restores', async ({ page, context }) => {
    await signIn(context, `ai-selection-${randomUUID()}@hosted.test`);
    const model = await prepareControlledRewrite(context.request);
    const document = await createDocument(context, 'AI selection.docx', ORIGINAL_TEXT);
    ownedIds.add(document.id);
    await openSavedDocument(page, document, ORIGINAL_TEXT);
    const editor = await prepareSelection(page);
    await showAssistant(page);
    await expect(page.getByRole('button', { name: 'Rewrite selection', exact: true })).toBeEnabled();
    await startSelectedRewrite(page, model);

    await releaseRewrite(context.request, model);

    await expectRevision(editor);
    await expectRevisionXml(page);
    await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
    expect(await streamStatus(context.request, model)).toMatchObject({ finished: true, disconnected: false });
    const sidebarToggle = page.getByRole('button', { name: 'Toggle comments sidebar', exact: true });
    if (await sidebarToggle.getAttribute('aria-pressed') === 'false') await sidebarToggle.click();
    const card = page.locator('.docx-tracked-change-card').first();
    await expect(card).toBeVisible();
    const reject = card.locator('button[title="Reject"]');
    if (!(await reject.isVisible())) await card.click();
    await reject.click();

    await expect(editor.locator('.docx-insertion, .docx-deletion')).toHaveCount(0);
    await expect(editor).toHaveText(ORIGINAL_TEXT);
    const rejectedXml = await exportedDocumentXml(page);
    expect(rejectedXml).toContain(ORIGINAL_TEXT);
    expect(rejectedXml).not.toContain(REWRITE_TEXT);
    expect(rejectedXml).not.toMatch(/<w:(?:ins|del)(?:\s|>)/);
  });

  test('native AI selection has a tracked rewrite that Undo restores', async ({ page, context }) => {
    await signIn(context, `ai-undo-${randomUUID()}@hosted.test`);
    const model = await prepareControlledRewrite(context.request);
    const document = await createDocument(context, 'AI undo.docx', ORIGINAL_TEXT);
    ownedIds.add(document.id);
    await openSavedDocument(page, document, ORIGINAL_TEXT);
    const editor = await prepareSelection(page);
    await showAssistant(page);
    await startSelectedRewrite(page, model);

    await releaseRewrite(context.request, model);

    await expectRevision(editor);
    await expectRevisionXml(page);
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect(editor.locator('.docx-insertion, .docx-deletion')).toHaveCount(0);
    await expect(editor).toHaveText(ORIGINAL_TEXT);
    const undoneXml = await exportedDocumentXml(page);
    expect(undoneXml).toContain(ORIGINAL_TEXT);
    expect(undoneXml).not.toContain(REWRITE_TEXT);
    expect(undoneXml).not.toMatch(/<w:(?:ins|del)(?:\s|>)/);
  });

  test('native AI selection changed before completion never becomes a tracked rewrite', async ({ page, context }) => {
    await signIn(context, `ai-stale-${randomUUID()}@hosted.test`);
    const model = await prepareControlledRewrite(context.request);
    const document = await createDocument(context, 'AI stale selection.docx', ORIGINAL_TEXT);
    ownedIds.add(document.id);
    await openSavedDocument(page, document, ORIGINAL_TEXT);
    const editor = await prepareSelection(page);
    await showAssistant(page);
    await startSelectedRewrite(page, model);

    await prepareSelection(page, 'Original'.length);
    await releaseRewrite(context.request, model);

    const assistant = page.getByRole('region', { name: 'AI assistant' });
    await expect(assistant.getByText(REWRITE_TEXT, { exact: true })).toBeVisible();
    await expect(assistant.getByText(/selection changed while generating/i)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
    expect(await streamStatus(context.request, model)).toMatchObject({ finished: true });
    await expect(editor.locator('.docx-insertion, .docx-deletion')).toHaveCount(0);
    await expect(editor).toHaveText(ORIGINAL_TEXT);
  });

  test('native AI selection stopped before completion releases the provider without a rewrite', async ({ page, context }) => {
    await signIn(context, `ai-stop-selection-${randomUUID()}@hosted.test`);
    const model = await prepareControlledRewrite(context.request);
    const document = await createDocument(context, 'AI stopped selection.docx', ORIGINAL_TEXT);
    ownedIds.add(document.id);
    await openSavedDocument(page, document, ORIGINAL_TEXT);
    const editor = await prepareSelection(page);
    await showAssistant(page);
    await startSelectedRewrite(page, model);

    await page.getByRole('button', { name: 'Stop', exact: true }).click();

    await expect.poll(async () => (await streamStatus(context.request, model)).disconnected).toBe(true);
    await releaseRewrite(context.request, model);
    const assistant = page.getByRole('region', { name: 'AI assistant' });
    await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
    await expect(assistant.getByText(REWRITE_TEXT.slice(0, 4), { exact: true })).toBeVisible();
    await expect(assistant.getByText(REWRITE_TEXT, { exact: true })).toHaveCount(0);
    await expect(assistant.getByRole('alert')).toHaveCount(0);
    await expect(editor.locator('.docx-insertion, .docx-deletion')).toHaveCount(0);
    await expect(editor).toHaveText(ORIGINAL_TEXT);
    expect(await streamStatus(context.request, model)).toMatchObject({ disconnected: true, released: true, finished: false });
  });

  test('native AI selection cannot mutate another document opened before completion', async ({ page, context }) => {
    await signIn(context, `ai-switch-${randomUUID()}@hosted.test`);
    const model = await prepareControlledRewrite(context.request);
    const first = await createDocument(context, 'AI switch A.docx', ORIGINAL_TEXT);
    ownedIds.add(first.id);
    const next = await createDocument(context, 'AI switch B.docx', 'Second document remains unchanged.');
    ownedIds.add(next.id);
    await openSavedDocument(page, first, ORIGINAL_TEXT);
    await prepareSelection(page);
    await showAssistant(page);
    await startSelectedRewrite(page, model);

    await page.keyboard.press('ControlOrMeta+P');
    await page.getByRole('option').filter({ hasText: next.name }).click();
    await expect(page.getByRole('textbox', { name: 'Document name', exact: true })).toHaveValue(next.name);
    await expect.poll(async () => (await streamStatus(context.request, model)).disconnected).toBe(true);
    await releaseRewrite(context.request, model);

    const editor = page.locator('.paged-editor__hidden-pm .ProseMirror[contenteditable="true"]');
    await expect(editor).toHaveText('Second document remains unchanged.');
    await expect(editor.locator('.docx-insertion, .docx-deletion')).toHaveCount(0);
    expect(new URL(page.url()).searchParams.get('documentId')).toBe(next.id);
    expect(await streamStatus(context.request, model)).toMatchObject({ disconnected: true, released: true, finished: false });
    const secondXml = await exportedDocumentXml(page);
    expect(secondXml).toContain('Second document remains unchanged.');
    expect(secondXml).not.toContain(REWRITE_TEXT);
  });

  test('streams an answer end-to-end through the gateway and the stub provider', async ({
    page,
    context,
  }) => {
    const runId = randomUUID().slice(0, 8);
    await signIn(context, `ai-owner-${runId}@hosted.test`);
    await enableAi(context);

    await openAssistant(page);
    const composer = page.getByPlaceholder('Ask about this document…');
    await composer.fill('Summarize this document');
    await composer.press('Enter');

    // The stub streams three Vietnamese UTF-8 events; the assembled answer
    // must land intact through the gateway's re-encoding.
    await expect(page.getByText('Xin chào từ AI stub.')).toBeVisible({ timeout: 20_000 });
    await expect(composer).toBeEnabled();
  });

  test('stop cancels a slow stream without an error surface', async ({ page, context }) => {
    const runId = randomUUID().slice(0, 8);
    await signIn(context, `ai-stop-${runId}@hosted.test`);
    await enableAi(context);

    await openAssistant(page);
    const composer = page.getByPlaceholder('Ask about this document…');
    // The stub streams slowly when the prompt mentions "slow".
    await composer.fill('slow please');
    await composer.press('Enter');

    await expect(page.getByText(/Xin chào/).first()).toBeVisible({ timeout: 20_000 });
    await page.getByRole('button', { name: 'Stop' }).click();
    // The partial answer stays, the pending state releases, and no error
    // surface appears for a deliberate stop.
    await expect(page.getByRole('button', { name: 'Stop' })).toHaveCount(0);
    await expect(composer).toBeEnabled();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(page.getByText('Xin chào từ AI stub.')).toHaveCount(0);
  });

  test('exhausting the hourly quota surfaces a retryable error', async ({ page, context }) => {
    const runId = randomUUID().slice(0, 8);
    await signIn(context, `ai-quota-${runId}@hosted.test`);
    await enableAi(context);

    // Three gateway calls burn this fresh user's hourly quota (limit 3).
    for (let index = 0; index < 3; index += 1) {
      const response = await context.request.post(`${API_BASE}/api/ai/chat`, {
        data: { messages: [{ role: 'user', content: `quota probe ${index}` }] },
      });
      expect(response.status()).toBe(200);
    }

    await openAssistant(page);
    const composer = page.getByPlaceholder('Ask about this document…');
    await composer.fill('one too many');
    await composer.press('Enter');

    await expect(page.getByText(/AI hourly quota reached/i).first()).toBeVisible({ timeout: 20_000 });
    await expect(composer).toBeEnabled();
  });

  test('AI settings persist and never expose key material', async ({ page, context }) => {
    const runId = randomUUID().slice(0, 8);
    await signIn(context, `ai-settings-${runId}@hosted.test`);
    await enableAi(context);

    await page.goto('/settings/ai');
    // The resolved endpoint is operator-owned and read-only.
    await expect(page.locator('input[name="baseUrl"]')).toHaveAttribute('readonly', '');
    // No key material anywhere in the served settings page.
    const pageText = await page.locator('body').innerText();
    expect(pageText).not.toContain('hosted-e2e-key');
    // The saved preference survives a reload.
    await page.reload();
    await expect(page.locator('input[name="enabled"]')).toBeChecked();
  });
});

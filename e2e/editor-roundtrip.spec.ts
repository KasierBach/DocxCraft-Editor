import type { Page } from '@playwright/test';
import JSZip from 'jszip';
import { createDocxFixture, expect, test } from './fixtures/documents';

const API_BASE = 'http://127.0.0.1:4175';
const TEXT_A = 'Bản lưu A tiếng Việt';
const TEXT_B = 'Chỉnh sửa B chưa lưu';

async function replaceText(page: Page, text: string) {
  const editor = page.locator('.ProseMirror[contenteditable="true"]').first();
  await expect(editor).toBeVisible();
  // The SDK owns an off-screen ProseMirror input and renders separate pages.
  // Focus its native input (as in the menu/auth regression); send real keys.
  await editor.focus();
  await expect(editor).toBeFocused();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.insertText(text);
  await expect(editor).toContainText(text);
  await expect(page.getByText('Edited', { exact: true })).toBeVisible();
}

async function documentXml(bytes: Buffer) {
  const zip = await JSZip.loadAsync(bytes);
  const entry = zip.file('word/document.xml');
  expect(entry, 'saved bytes must be a DOCX with a main document').not.toBeNull();
  return entry!.async('string');
}

test('F03: first native edit is dirty and recoverable without an initialization grace period', async ({ page, documents }) => {
  // Freeze only the app's elapsed-time check, not browser events or its SDK.
  // Readiness can take >800ms on CI; real wall time must not hide this branch.
  await page.addInitScript(() => { const now = Date.now(); Date.now = () => now; });
  const created = await documents.create(documents.name('Immediate Edit'), 'Initial clean document');
  await page.goto(`/app?source=saved&documentId=${created.id}`);
  await expect(page.locator('.editor-panel')).toContainText('Initial clean document');
  await expect(page.getByText('Edited', { exact: true })).not.toBeVisible();
  await page.route(`**/api/documents/${created.id}`, (route) => route.request().method() === 'PUT'
    ? route.fulfill({ status: 503, json: { error: 'Keep edits local for recovery witness' } }) : route.continue());
  await replaceText(page, TEXT_B);
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  await expect.poll(() => page.evaluate(async (id) => {
    const modulePath = '/src/lib/recoveryStore.ts';
    const store: typeof import('../src/lib/recoveryStore') = await import(modulePath);
    const snapshot = (await store.listRecoverySnapshots()).find((draft) => draft.documentId === id);
    return snapshot ? Array.from(new Uint8Array(snapshot.buffer)) : [];
  }, created.id).then(async (bytes) => bytes.length ? documentXml(Buffer.from(bytes)) : '')).toContain(TEXT_B);
  await page.reload();
  if (test.info().project.name === 'mobile-chromium') await page.getByRole('button', { name: 'Show document details', exact: true }).click();
  await expect(page.locator('.panel').filter({ has: page.getByRole('heading', { name: 'Recovery draft' }) })
    .getByRole('button', { name: 'Restore', exact: true })).toBeVisible();
});

test('F06: editing during a pending save keeps newer SDK content, dirty state and native recovery', async ({ page, request, documents }) => {
  const created = await documents.create(documents.name('Save Ordering'), 'Original document');
  await page.goto(`/app?source=saved&documentId=${created.id}`);
  await expect(page.locator('.editor-panel')).toContainText('Original document');
  await replaceText(page, TEXT_A);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void;
  const received = new Promise<void>((resolve) => { entered = resolve; });
  await page.route(`**/api/documents/${created.id}`, async (route) => {
    if (route.request().method() !== 'PUT') return route.continue();
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    entered();
    await held;
    await route.fulfill({ response });
  });
  try {
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await received;
    const persistedA = await request.get(`${API_BASE}/api/documents/${created.id}/content`);
    expect(await documentXml(await persistedA.body())).toContain(TEXT_A);
    await replaceText(page, TEXT_B);
    // Exercise the app's checkpoint listener with the actual SDK serializer
    // and native IndexedDB. This is not an OS crash/unload guarantee.
    await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    await expect.poll(async () => page.evaluate(async () => {
      const opened = indexedDB.open('docx-editor', 1);
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        opened.onsuccess = () => resolve(opened.result);
        opened.onerror = () => reject(opened.error);
      });
      try {
        const read = db.transaction('recovery-snapshots', 'readonly').objectStore('recovery-snapshots').getAll();
        const drafts = await new Promise<Array<{ documentId: string; buffer: ArrayBuffer }>>((resolve, reject) => {
          read.onsuccess = () => resolve(read.result);
          read.onerror = () => reject(read.error);
        });
        return drafts.map((draft) => ({ id: draft.documentId, bytes: Array.from(new Uint8Array(draft.buffer)) }));
      } finally { db.close(); }
    }).then(async (drafts) => {
      const draft = drafts.find((candidate) => candidate.id === created.id);
      return draft ? documentXml(Buffer.from(draft.bytes)) : '';
    })).toContain(TEXT_B);
    release();
    await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
    await expect(page.getByText('Edited', { exact: true })).toBeVisible();
    await expect(page.locator('.ProseMirror').first()).toContainText(TEXT_B);
    await page.unroute(`**/api/documents/${created.id}`);
    const saved = page.waitForResponse((response) => response.url().endsWith(`/api/documents/${created.id}`) && response.request().method() === 'PUT');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    expect((await saved).status()).toBe(200);
    await expect(page.getByText('Edited', { exact: true })).not.toBeVisible();
    const persistedB = await request.get(`${API_BASE}/api/documents/${created.id}/content`);
    expect(await documentXml(await persistedB.body())).toContain(TEXT_B);
    await page.reload();
    await expect(page.getByRole('heading', { name: 'DOCX Workspace' })).toBeVisible();
    await expect(page.locator('.editor-panel')).toContainText(TEXT_B);
  } finally { release(); }
});

test('F07: a late saved response for A does not change the active SDK document B', async ({ page, request, documents }) => {
  const a = await documents.create(documents.name('Pending A'), 'Document A original');
  const b = await documents.create(documents.name('Selected B'), 'Document B stays active');
  await page.goto(`/app?source=saved&documentId=${a.id}`);
  await expect(page.locator('.editor-panel')).toContainText('Document A original');
  await replaceText(page, TEXT_A);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void;
  const received = new Promise<void>((resolve) => { entered = resolve; });
  await page.route(`**/api/documents/${a.id}`, async (route) => {
    if (route.request().method() !== 'PUT') return route.continue();
    const response = await route.fetch();
    entered();
    await held;
    await route.fulfill({ response });
  });
  try {
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await received;
    page.once('dialog', (dialog) => dialog.accept());
    await page.keyboard.press('ControlOrMeta+P');
    await page.getByRole('option').filter({ hasText: b.name }).click();
    await expect(page.getByRole('textbox', { name: 'Document name' })).toHaveValue(b.name);
    await expect(page.locator('.editor-panel')).toContainText('Document B stays active');
    release();
    await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
    await expect(page.getByRole('textbox', { name: 'Document name' })).toHaveValue(b.name);
    expect(new URL(page.url()).searchParams.get('documentId')).toBe(b.id);
    await expect(page.locator('.editor-panel')).toContainText('Document B stays active');
    const persistedA = await request.get(`${API_BASE}/api/documents/${a.id}/content`);
    expect(await documentXml(await persistedA.body())).toContain(TEXT_A);
  } finally { release(); }
});

test('F06: a first save of an imported DOCX does not reparse stale bytes over later edits', async ({ page, documents }) => {
  const name = documents.name('First Save');
  await page.goto('/app');
  await page.locator('input[type="file"][aria-label="Open .docx from computer"]').setInputFiles({ name, mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: await createDocxFixture('Imported original') });
  await expect(page.locator('.editor-panel')).toContainText('Imported original');
  await replaceText(page, TEXT_A);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void;
  const received = new Promise<void>((resolve) => { entered = resolve; });
  await page.route('**/api/documents', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const response = await route.fetch();
    const created = await response.json() as { id: string };
    documents.own(created.id);
    entered();
    await held;
    await route.fulfill({ response });
  });
  try {
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await received;
    await replaceText(page, TEXT_B);
    release();
    await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
    await expect(page.getByText('Edited', { exact: true })).toBeVisible();
    await expect(page.locator('.ProseMirror').first()).toContainText(TEXT_B);
    // The write's loading flag can settle before App applies the returned
    // identity and updates history. Wait for that observable completion.
    await expect.poll(() => new URL(page.url()).searchParams.get('source')).toBe('saved');
  } finally { release(); }
});

test('F10: restoring the older version through the sidebar restores exact text and creates a new version', async ({ page, request, documents }) => {
  const created = await documents.create(documents.name('UI Restore'), 'Old conclusion — giữ nguyên');
  const updated = await request.put(`${API_BASE}/api/documents/${created.id}`, {
    headers: { 'content-type': 'application/octet-stream', 'x-document-name': encodeURIComponent(created.name) },
    data: await createDocxFixture('New conclusion — nội dung khác'),
  });
  expect(updated.status()).toBe(200);
  await page.goto(`/app?source=saved&documentId=${created.id}`);
  await expect(page.locator('.editor-panel')).toContainText('New conclusion — nội dung khác');
  if (test.info().project.name === 'mobile-chromium') await page.getByRole('button', { name: 'Show document details', exact: true }).click();
  const versions = page.locator('.version-history-list .saved-document-card');
  await expect(versions).toHaveCount(2);
  await versions.last().getByRole('button', { name: /restore version/i }).click();
  await expect(page.locator('.editor-panel')).toContainText('Old conclusion — giữ nguyên');
  await expect(page.locator('.editor-panel')).not.toContainText('New conclusion — nội dung khác');
  const persisted = await request.get(`${API_BASE}/api/documents/${created.id}/content`);
  const xml = await documentXml(await persisted.body());
  expect(xml).toContain('Old conclusion — giữ nguyên');
  expect(xml).not.toContain('New conclusion — nội dung khác');
  await expect(versions).toHaveCount(3);
  expect(new URL(page.url()).searchParams.get('documentId')).toBe(created.id);
});

test('F03/F05: Vietnamese typing, native undo/redo and bold formatting persist after save and reload', async ({ page, request, documents }) => {
  const created = await documents.create(documents.name('Typing Format'), 'Original before typing');
  await page.goto(`/app?source=saved&documentId=${created.id}`);
  const editor = page.locator('.ProseMirror').first();
  await expect(editor).toContainText('Original before typing');
  await replaceText(page, TEXT_A);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(editor).toContainText('Original before typing');
  await expect(editor).not.toContainText(TEXT_A);
  await page.keyboard.press('ControlOrMeta+y');
  await expect(editor).toContainText(TEXT_A);
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('ControlOrMeta+b');
  await expect(editor.locator('strong').filter({ hasText: TEXT_A })).toHaveCount(1);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Edited', { exact: true })).not.toBeVisible();
  const xml = await documentXml(await (await request.get(`${API_BASE}/api/documents/${created.id}/content`)).body());
  expect(xml).toContain(TEXT_A);
  expect(xml).toMatch(/<w:b(?:\s|\/|>)/);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'DOCX Workspace' })).toBeVisible();
  await expect(editor).toContainText(TEXT_A);
  await expect(editor.locator('strong').filter({ hasText: TEXT_A })).toHaveCount(1);
});

test('F05: physical Shift+Z redo restores the typed text in the real SDK editor', async ({ page, documents }) => {
  const created = await documents.create(documents.name('Shift Redo'), 'Before alias undo');
  await page.goto(`/app?source=saved&documentId=${created.id}`);
  const editor = page.locator('.ProseMirror').first();
  await expect(editor).toContainText('Before alias undo');
  await replaceText(page, TEXT_A);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(editor).toContainText('Before alias undo');
  await expect(editor).not.toContainText(TEXT_A);
  await page.keyboard.press('ControlOrMeta+Shift+Z');
  await expect(editor).toContainText(TEXT_A);
});

test('F05: direction chords preserve LTR/RTL and their redo history', async ({ page, documents }) => {
  const created = await documents.create(documents.name('Direction History'), 'Direction stays deliberate');
  await page.goto(`/app?source=saved&documentId=${created.id}`);
  const editor = page.locator('.ProseMirror').first();
  await expect(editor).toContainText('Direction stays deliberate');
  await replaceText(page, TEXT_A);
  const paragraph = editor.locator('p').first();
  await page.keyboard.press('ControlOrMeta+ShiftRight');
  await expect(paragraph).toHaveAttribute('dir', 'rtl');
  await page.keyboard.press('ControlOrMeta+z');
  await expect(paragraph).not.toHaveAttribute('dir', 'rtl');
  await page.keyboard.press('ControlOrMeta+Shift+Z');
  await expect(paragraph).toHaveAttribute('dir', 'rtl');
  await expect(editor).toContainText(TEXT_A);
  await page.keyboard.press('ControlOrMeta+ShiftLeft');
  await expect(paragraph).not.toHaveAttribute('dir', 'rtl');
});

test('F10: a missing version keeps the active editor and persisted bytes unchanged', async ({ page, request, documents }) => {
  const created = await documents.create(documents.name('Missing Restore'), 'Keep original content');
  await page.goto(`/app?source=saved&documentId=${created.id}`);
  await expect(page.locator('.editor-panel')).toContainText('Keep original content');
  if (test.info().project.name === 'mobile-chromium') await page.getByRole('button', { name: 'Show document details', exact: true }).click();
  await page.route(`**/api/documents/${created.id}/versions/*/content`, (route) => route.fulfill({ status: 404, json: { message: 'Version removed during restore.' } }));
  await page.locator('.version-history-list').getByRole('button', { name: /restore version/i }).click();
  await expect(page.getByText('Version removed during restore.', { exact: true }).first()).toBeVisible();
  await expect(page.locator('.editor-panel')).toContainText('Keep original content');
  expect(await documentXml(await (await request.get(`${API_BASE}/api/documents/${created.id}/content`)).body())).toContain('Keep original content');
  const versions = await (await request.get(`${API_BASE}/api/documents/${created.id}/versions`)).json() as unknown[];
  expect(versions).toHaveLength(1);
});

test('F10/F07: a late restore of A does not replace the active editor B', async ({ page, request, documents }) => {
  const a = await documents.create(documents.name('Late Restore A'), 'Restore A only');
  const b = await documents.create(documents.name('Late Restore B'), 'Stay on document B');
  await page.goto(`/app?source=saved&documentId=${a.id}`);
  await expect(page.locator('.editor-panel')).toContainText('Restore A only');
  if (test.info().project.name === 'mobile-chromium') await page.getByRole('button', { name: 'Show document details', exact: true }).click();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void;
  const received = new Promise<void>((resolve) => { entered = resolve; });
  await page.route(`**/api/documents/${a.id}/versions/*/content`, async (route) => {
    const response = await route.fetch();
    entered();
    await held;
    await route.fulfill({ response });
  });
  try {
    await page.locator('.version-history-list').getByRole('button', { name: /restore version/i }).click();
    await received;
    if (test.info().project.name === 'mobile-chromium') await page.getByRole('button', { name: 'Close document details', exact: true }).click();
    await page.keyboard.press('ControlOrMeta+p');
    await page.getByRole('option').filter({ hasText: b.name }).click();
    await expect(page.locator('.editor-panel')).toContainText('Stay on document B');
    release();
    await expect.poll(async () => (await (await request.get(`${API_BASE}/api/documents/${a.id}/versions`)).json() as unknown[]).length).toBe(2);
    // Wait for the async restore's visible completion before checking B;
    // otherwise a pre-completion assertion would falsely bless a stale load.
    await expect(page.getByText(`Restored a saved version of ${a.name}.`, { exact: true }).first()).toBeVisible();
    await expect(page.getByRole('textbox', { name: 'Document name' })).toHaveValue(b.name);
    await expect(page.locator('.editor-panel')).toContainText('Stay on document B');
    expect(new URL(page.url()).searchParams.get('documentId')).toBe(b.id);
  } finally { release(); }
});

import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/documents';

const editorInput = (page: Page) => page.locator('.ProseMirror[contenteditable="true"]').first();

async function typeUnsavedDraft(page: Page, text: string) {
  const editor = editorInput(page);
  await expect(editor).toContainText('Docx Editor Scroll Demo');
  await editor.focus();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.insertText(text);
  await expect(editor).toContainText(text);
  await expect(page.getByText('Edited', { exact: true })).toBeVisible();
}

async function openEditorMenuItem(page: Page, name: string) {
  await page.getByRole('button', { name: 'More actions', exact: true }).click();
  await page.getByRole('menuitem', { name, exact: true }).click();
}

for (const { action, path } of [
  { action: 'My documents', path: '/documents' },
  { action: 'Settings', path: '/settings' },
  { action: 'browser Back', path: '/' },
]) {
  test(`keeps newly typed DOCX content when leaving via ${action}`, async ({ page, isMobile }) => {
    if (action === 'browser Back') {
      // A router-created history entry is required to exercise native Back.
      await page.goto('/');
      await page.getByRole('button', { name: 'Start editing — no install', exact: true }).click();
    } else {
      await page.goto('/app');
    }
    await expect(page).toHaveURL(/\/app(?:\?|$)/);
    const text = `Bản nháp mới khi rời bằng ${action}`;
    await typeUnsavedDraft(page, text);

    if (action === 'browser Back') await page.goBack();
    else await openEditorMenuItem(page, action);

    await expect.poll(() => new URL(page.url()).pathname).toBe(path);
    await expect(page.locator('.app-shell')).toHaveCount(0);
    if (action === 'browser Back') await page.goForward();
    else await page.goBack();

    await expect(page).toHaveURL(/\/app(?:\?|$)/);
    await expect(editorInput(page)).toContainText('Docx Editor Scroll Demo');
    if (isMobile) {
      await page.getByRole('button', { name: 'Show document details', exact: true }).click();
    }
    const recovery = page.locator('.panel').filter({
      has: page.getByRole('heading', { name: 'Recovery draft', exact: true }),
    });
    const restore = recovery.getByRole('button', { name: 'Restore', exact: true });
    await expect(restore).toBeVisible();
    await restore.click();
    await expect(editorInput(page)).toContainText(text);
    await expect(page.getByText('Edited', { exact: true })).toBeVisible();
  });
}

test('a failed draft write keeps the editor open unless the user confirms leaving', async ({ page }) => {
  await page.goto('/app');
  const text = 'Bản nháp giữ lại khi IndexedDB từ chối ghi';
  await typeUnsavedDraft(page, text);
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      const request = key === undefined ? put.call(this, value) : put.call(this, value, key);
      if (this.name === 'recovery-snapshots') this.transaction.abort();
      return request;
    };
  });

  const stayDialog = page.waitForEvent('dialog');
  const firstNavigation = openEditorMenuItem(page, 'My documents');
  const prompt = await stayDialog;
  const message = prompt.message();
  await prompt.dismiss();
  await firstNavigation;
  expect(message).toContain('Could not save a recovery draft');
  await expect(page).toHaveURL(/\/app(?:\?|$)/);
  await expect(editorInput(page)).toContainText(text);
  await expect(page.getByText('Edited', { exact: true })).toBeVisible();

  const leaveDialog = page.waitForEvent('dialog');
  const secondNavigation = openEditorMenuItem(page, 'My documents');
  await (await leaveDialog).accept();
  await secondNavigation;
  await expect(page).toHaveURL(/\/documents$/);
  await expect(page.locator('.app-shell')).toHaveCount(0);
});

test('navigation checkpoints edits made while an earlier draft write is pending', async ({ page, isMobile }) => {
  await page.goto('/app');
  await typeUnsavedDraft(page, 'Nội dung trước khi bản nháp được ghi');
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    const draftWrite = { started: false, release: false };
    Object.assign(window, { draftWrite });
    IDBObjectStore.prototype.put = function (value, key) {
      const request = key === undefined ? put.call(this, value) : put.call(this, value, key);
      if (this.name === 'recovery-snapshots' && !draftWrite.started) {
        draftWrite.started = true;
        // Keep the native transaction pending while typing into the live editor.
        const hold = () => {
          if (!draftWrite.release) this.get(value.key).onsuccess = hold;
        };
        hold();
      }
      return request;
    };
  });

  const text = 'Nội dung mới nhất trong lúc đang ghi bản nháp';
  try {
    await openEditorMenuItem(page, 'My documents');
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'draftWrite').started)).toBe(true);
    await expect(page).toHaveURL(/\/app(?:\?|$)/);
    await editorInput(page).focus();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.insertText(text);
    await expect(editorInput(page)).toContainText(text);
  } finally {
    await page.evaluate(() => { Reflect.get(window, 'draftWrite').release = true; });
  }
  await expect(page).toHaveURL(/\/documents$/);
  await page.getByRole('button', { name: 'Back to editor', exact: true }).click();
  if (isMobile) {
    await page.getByRole('button', { name: 'Show document details', exact: true }).click();
  }
  const recovery = page.locator('.panel').filter({
    has: page.getByRole('heading', { name: 'Recovery draft', exact: true }),
  });
  await recovery.getByRole('button', { name: 'Restore', exact: true }).click();
  await expect(editorInput(page)).toContainText(text);
});

test('a document saved to the library can leave without a confirmation', async ({ page, documents }) => {
  await page.goto('/app');
  await typeUnsavedDraft(page, 'Nội dung đã lưu trước khi rời editor');
  const saved = page.waitForResponse((response) =>
    new URL(response.url()).pathname === '/api/documents' && response.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  const response = await saved;
  expect(response.status()).toBe(201);
  documents.own((await response.json()).id);
  await expect(page.getByText('Edited', { exact: true })).toBeHidden();

  const prompts: string[] = [];
  page.on('dialog', async (dialog) => {
    prompts.push(dialog.message());
    await dialog.dismiss();
  });
  await openEditorMenuItem(page, 'Settings');
  await expect(page.getByRole('button', { name: 'Back to editor', exact: true })).toBeVisible();
  expect(prompts).toEqual([]);
});

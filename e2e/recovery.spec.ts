import { API_ORIGIN } from './fixtures/apiOrigin';
import JSZip from 'jszip';
import { createDocxFixture, expect, openSavedDocument, test } from './fixtures/documents';

test('F09: saving B preserves A while its native recovery transaction is pending', async ({ page, documents, request }) => {
  const a = await documents.create(documents.name('Pending recovery A'), 'Original A');
  const b = await documents.create(documents.name('Save recovery B'), 'Original B');
  await openSavedDocument(page, a, 'Original A');
  await page.evaluate((id) => {
    const put = IDBObjectStore.prototype.put;
    Object.assign(window, { heldRecoveryWrite: false, releaseRecoveryWrite: false });
    IDBObjectStore.prototype.put = function (value, key) {
      const request = key === undefined ? put.call(this, value) : put.call(this, value, key);
      if (this.name === 'recovery-snapshots' && value.documentId === id) {
        Object.assign(window, { heldRecoveryWrite: true });
        // Keep the actual native transaction active, not a fake database.
        const hold = () => {
          if ((window as unknown as { releaseRecoveryWrite: boolean }).releaseRecoveryWrite) return;
          this.get(value.key).onsuccess = hold;
        };
        hold();
      }
      return request;
    };
  }, a.id);
  try {
    const editor = page.locator('.ProseMirror[contenteditable="true"]').first();
    await editor.focus();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.insertText('Pending native draft A');
    await expect(page.getByText('Edited', { exact: true })).toBeVisible();
    await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    await expect.poll(() => page.evaluate(() => Boolean((window as unknown as { heldRecoveryWrite: boolean }).heldRecoveryWrite))).toBe(true);
    page.once('dialog', (dialog) => dialog.accept());
    await page.keyboard.press('ControlOrMeta+P');
    await page.getByRole('option').filter({ hasText: b.name }).click();
    await expect(page.locator('.editor-panel')).toContainText('Original B');
    const saved = page.waitForResponse((response) => response.url().endsWith(`/api/documents/${b.id}`) && response.request().method() === 'PUT');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    expect((await saved).status()).toBe(200);
    await page.evaluate(() => Object.assign(window, { releaseRecoveryWrite: true }));
    await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeEnabled();
    if (test.info().project.name === 'mobile-chromium') await page.getByRole('button', { name: 'Show document details', exact: true }).click();
    // This offer appears only after B's discard/refresh settles. Do not accept
    // transient A bytes that a later cleanup might still delete.
    await expect(page.getByRole('heading', { name: 'Recovery draft', exact: true })).toBeVisible();
    await expect.poll(() => page.evaluate(async () => {
      const modulePath = '/src/lib/recoveryStore.ts';
      const store: typeof import('../src/lib/recoveryStore') = await import(modulePath);
      return (await store.listRecoverySnapshots()).map((snapshot) => ({ id: snapshot.documentId, bytes: Array.from(new Uint8Array(snapshot.buffer)) }));
    }).then(async (snapshots) => {
      const snapshot = snapshots.find((draft) => draft.id === a.id);
      if (!snapshot) return '';
      const zip = await JSZip.loadAsync(Buffer.from(snapshot.bytes));
      return zip.file('word/document.xml')!.async('string');
    })).toContain('Pending native draft A');
    expect(await page.evaluate(async () => {
      const modulePath = '/src/lib/recoveryStore.ts';
      const store: typeof import('../src/lib/recoveryStore') = await import(modulePath);
      return (await store.listRecoverySnapshots()).map((snapshot) => snapshot.documentId);
    })).toEqual([a.id]);
    expect(new URL(page.url()).searchParams.get('documentId')).toBe(b.id);
    const storedB = await request.get(`${API_ORIGIN}/api/documents/${b.id}/content`);
    const zipB = await JSZip.loadAsync(await storedB.body());
    expect(await zipB.file('word/document.xml')!.async('string')).toContain('Original B');
  } finally {
    await page.evaluate(() => Object.assign(window, { releaseRecoveryWrite: true })).catch(() => undefined);
  }
});

test('F09: unsaved native IndexedDB bytes survive reload and restore into the real editor', async ({ page, request, documents }) => {
  const document = await documents.create(documents.name('Recovery Reload'), 'Server original');
  await openSavedDocument(page, document, 'Server original');
  // Hold automatic server writes so recovery, not autosave, owns this proof.
  await page.route(`**/api/documents/${document.id}`, (route) => route.request().method() === 'PUT'
    ? route.fulfill({ status: 503, json: { error: 'Offline during recovery test' } }) : route.continue());
  const editor = page.locator('.ProseMirror[contenteditable="true"]').first();
  await editor.focus();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.insertText('Bản phục hồi chưa lưu');
  await expect(page.getByText('Edited', { exact: true })).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  await expect.poll(() => page.evaluate(async (id) => {
    const modulePath = '/src/lib/recoveryStore.ts';
    const store: typeof import('../src/lib/recoveryStore') = await import(modulePath);
    const snapshot = await store.readRecoverySnapshot({ sourceKind: 'saved-document', documentId: id, documentName: '' });
    return snapshot ? Array.from(new Uint8Array(snapshot.buffer)) : [];
  }, document.id).then(async (bytes) => bytes.length
    ? (await JSZip.loadAsync(Buffer.from(bytes))).file('word/document.xml')!.async('string') : '')).toContain('Bản phục hồi chưa lưu');
  const persisted = await request.get(`${API_ORIGIN}/api/documents/${document.id}/content`);
  const persistedZip = await JSZip.loadAsync(await persisted.body());
  expect(await persistedZip.file('word/document.xml')!.async('string')).toContain('Server original');
  page.once('dialog', (dialog) => dialog.accept());
  await page.reload();
  await expect(page.getByRole('heading', { name: 'DOCX Workspace' })).toBeVisible();
  await expect(page.locator('.editor-panel')).toContainText('Server original');
  if (test.info().project.name === 'mobile-chromium') {
    await page.getByRole('button', { name: 'Show document details', exact: true }).click();
  }
  const recovery = page.locator('.panel').filter({ has: page.getByRole('heading', { name: 'Recovery draft' }) });
  await recovery.getByRole('button', { name: 'Restore', exact: true }).click();
  await expect(page.locator('.editor-panel')).toContainText('Bản phục hồi chưa lưu');
  await expect(page.getByText('Edited', { exact: true })).toBeVisible();
  expect(new URL(page.url()).searchParams.get('documentId')).toBe(document.id);
});

test('F09: target A restores even when B is newer, and discarding A leaves B intact', async ({ page }) => {
  await page.goto('/settings/data');
  const bytesA = Array.from(await createDocxFixture('Recover target A'));
  const bytesB = Array.from(await createDocxFixture('Newer target B'));
  await page.evaluate(async ({ bytesA, bytesB }) => {
    const modulePath = '/src/lib/recoveryStore.ts';
    const store: typeof import('../src/lib/recoveryStore') = await import(modulePath);
    await store.saveRecoverySnapshot({ sourceKind: 'local-file', documentId: null, documentName: 'Target A.docx', activeParaId: null, savedAt: '2026-10-04T01:00:00.000Z', buffer: new Uint8Array(bytesA).buffer });
    await store.saveRecoverySnapshot({ sourceKind: 'local-file', documentId: null, documentName: 'Target B.docx', activeParaId: null, savedAt: '2026-10-04T02:00:00.000Z', buffer: new Uint8Array(bytesB).buffer });
  }, { bytesA, bytesB });
  await page.reload();
  await page.locator('.saved-document-card').filter({ hasText: 'Target A.docx' }).getByRole('button', { name: 'Discard draft' }).click();
  await expect(page.getByText('Target A.docx', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Target B.docx', { exact: true })).toBeVisible();
  await page.evaluate(async (bytes) => {
    const modulePath = '/src/lib/recoveryStore.ts';
    const store: typeof import('../src/lib/recoveryStore') = await import(modulePath);
    await store.saveRecoverySnapshot({ sourceKind: 'local-file', documentId: null, documentName: 'Target A.docx', activeParaId: null, savedAt: '2026-10-04T01:00:00.000Z', buffer: new Uint8Array(bytes).buffer });
  }, bytesA);
  await page.reload();
  await page.locator('.saved-document-card').filter({ hasText: 'Target A.docx' }).getByRole('link').click();
  await expect(page.getByRole('heading', { name: 'DOCX Workspace' })).toBeVisible();
  if (test.info().project.name === 'mobile-chromium') await page.getByRole('button', { name: 'Show document details', exact: true }).click();
  await page.locator('.panel').filter({ has: page.getByRole('heading', { name: 'Recovery draft' }) }).getByRole('button', { name: 'Restore', exact: true }).click();
  await expect(page.locator('.editor-panel')).toContainText('Recover target A');
  await expect(page.getByRole('textbox', { name: 'Document name' })).toHaveValue('Target A.docx');
  const stored = await page.evaluate(async () => {
    const modulePath = '/src/lib/recoveryStore.ts';
    const store: typeof import('../src/lib/recoveryStore') = await import(modulePath);
    return (await store.listRecoverySnapshots()).map((snapshot) => ({ name: snapshot.documentName, bytes: Array.from(new Uint8Array(snapshot.buffer)) }));
  });
  expect(stored.find((snapshot) => snapshot.name === 'Target B.docx')?.bytes).toEqual(bytesB);
});

for (const saveAction of ['Save', 'Save as copy']) {
  test(`Restore keeps the original through failed writes and reload, then retires it after ${saveAction}`, async ({ page, documents, request }, testInfo) => {
    const name = documents.name('Recovered sample');
    const text = 'Văn bản khôi phục phải còn sau lần tải lại tiếp theo';
    await page.goto('/settings/data');
    await page.evaluate(async ({ name, bytes }) => {
      const modulePath = '/src/lib/recoveryStore.ts';
      const recovery: typeof import('../src/lib/recoveryStore') = await import(modulePath);
      await recovery.saveRecoverySnapshot({
        sourceKind: 'sample', documentId: null, documentName: name,
        activeParaId: null, savedAt: new Date().toISOString(), buffer: new Uint8Array(bytes).buffer,
      });
    }, { name, bytes: Array.from(await createDocxFixture(text)) });
    await page.addInitScript(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value, key) {
        const request = key === undefined ? put.call(this, value) : put.call(this, value, key);
        if (this.name === 'recovery-snapshots') {
          this.transaction.addEventListener('abort', () => {
            document.documentElement.dataset.recoveryWriteAborted = 'true';
          }, { once: true });
          this.transaction.abort();
        }
        return request;
      };
    });
    await page.goto('/app');

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(page.locator('.ProseMirror').first()).toContainText('Docx Editor Scroll Demo');
      if (testInfo.project.name === 'mobile-chromium') {
        await page.getByRole('button', { name: 'Show document details', exact: true }).click();
      }
      const recovery = page.locator('.panel').filter({
        has: page.getByRole('heading', { name: 'Recovery draft', exact: true }),
      });
      await recovery.getByRole('button', { name: 'Restore', exact: true }).click();
      await expect(page.locator('.ProseMirror').first()).toContainText(text);
      if (attempt === 0) {
        await expect(page.getByText('Edited', { exact: true })).toBeVisible();
        await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
        await expect(page.locator('html')).toHaveAttribute('data-recovery-write-aborted', 'true');
        page.once('dialog', (dialog) => dialog.accept());
        await page.reload();
      }
    }

    if (testInfo.project.name === 'mobile-chromium') {
      await page.getByRole('button', { name: 'Close document details', exact: true }).click();
    }
    const saveAsCopy = saveAction === 'Save as copy';
    if (saveAsCopy) {
      await page.getByRole('button', { name: 'More actions', exact: true }).click();
    }
    const save = saveAsCopy
      ? page.getByRole('menuitem', { name: /^Save as Copy$/i })
      : page.getByRole('button', { name: 'Save', exact: true });
    const [response] = await Promise.all([
      page.waitForResponse((candidate) =>
        candidate.url().endsWith('/api/documents') && candidate.request().method() === 'POST',
      ),
      save.click(),
    ]);
    expect(response.status()).toBe(201);
    const { id } = await response.json() as { id: string };
    documents.own(id);
    await expect(page.getByText('Edited', { exact: true })).toBeHidden();
    const persisted = await request.get(`${API_ORIGIN}/api/documents/${id}/content`);
    expect(persisted.status()).toBe(200);
    const zip = await JSZip.loadAsync(await persisted.body());
    expect(await zip.file('word/document.xml')!.async('string')).toContain(text);
    await expect.poll(() => page.evaluate(async () => {
      const modulePath = '/src/lib/recoveryStore.ts';
      const recovery: typeof import('../src/lib/recoveryStore') = await import(modulePath);
      return (await recovery.listRecoverySnapshots()).map((draft) => draft.documentName);
    })).not.toContain(name);
  });
}

test('native transaction abort preserves committed bytes; old cleanup cannot delete a newer checkpoint', async ({ page }) => {
  await page.goto('/settings/data');
  const result = await page.evaluate(async () => {
    const modulePath = '/src/lib/recoveryStore.ts';
    const store: typeof import('../src/lib/recoveryStore') = await import(modulePath);
    const original = { sourceKind: 'saved-document' as const, documentId: 'native-test', documentName: 'Native.docx', activeParaId: null, savedAt: '2026-10-04T01:00:00.000Z', buffer: new Uint8Array([1]).buffer };
    await store.saveRecoverySnapshot(original);
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      const request = key === undefined ? put.call(this, value) : put.call(this, value, key);
      if (this.name === 'recovery-snapshots') this.transaction.abort();
      return request;
    };
    let rejected = false;
    try { await store.saveRecoverySnapshot({ ...original, buffer: new Uint8Array([2]).buffer }); }
    catch { rejected = true; }
    finally { IDBObjectStore.prototype.put = put; }
    const afterAbort = (await store.readRecoverySnapshot())?.buffer;
    const newer = { ...original, buffer: new Uint8Array([3]).buffer };
    await store.saveRecoverySnapshot(newer);
    await store.clearRecoverySnapshot(original);
    const afterOldCleanup = (await store.readRecoverySnapshot())?.buffer;
    await store.clearRecoverySnapshot(newer);
    return { rejected, afterAbort: Array.from(new Uint8Array(afterAbort ?? new ArrayBuffer(0))), afterOldCleanup: Array.from(new Uint8Array(afterOldCleanup ?? new ArrayBuffer(0))), afterExactCleanup: await store.listRecoverySnapshots() };
  });
  expect(result).toEqual({ rejected: true, afterAbort: [1], afterOldCleanup: [3], afterExactCleanup: [] });
});

test('operational limitation: a second-tab upgrade waits for v1 and unsupported versions preserve existing bytes', async ({ page, context }) => {
  await page.goto('/settings/data');
  await page.evaluate(async () => {
    const modulePath = '/src/lib/recoveryStore.ts';
    const store: typeof import('../src/lib/recoveryStore') = await import(modulePath);
    await store.saveRecoverySnapshot({ sourceKind: 'local-file', documentId: null, documentName: 'Upgrade.docx', activeParaId: null, savedAt: '2026-10-04T01:00:00.000Z', buffer: new Uint8Array([7]).buffer });
    const connection = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('docx-editor', 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    // No upgrade UI exists in v1. Hold a real connection to prove the actual
    // browser boundary, rather than inventing a successful fallback screen.
    Object.assign(window, { closeUpgradeTestConnection: () => connection.close() });
  });
  const secondTab = await context.newPage();
  try {
    await secondTab.goto('/settings/data');
    const blocked = await secondTab.evaluate(() => new Promise<boolean>((resolve, reject) => {
      const request = indexedDB.open('docx-editor', 2);
      request.onblocked = () => resolve(true);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        request.result.close();
        Object.assign(window, { upgradeTestCompleted: true });
      };
    }));
    expect(blocked).toBe(true);
    await page.evaluate(() => (window as unknown as { closeUpgradeTestConnection: () => void }).closeUpgradeTestConnection());
    await expect.poll(() => secondTab.evaluate(() => Boolean((window as unknown as { upgradeTestCompleted?: boolean }).upgradeTestCompleted))).toBe(true);
    const result = await secondTab.evaluate(async () => {
      const modulePath = '/src/lib/recoveryStore.ts';
      const store: typeof import('../src/lib/recoveryStore') = await import(modulePath);
      let errorName = '';
      try { await store.listRecoverySnapshots(); }
      catch (error) { errorName = (error as DOMException).name; }
      const bytes = await new Promise<number[]>((resolve, reject) => {
        const request = indexedDB.open('docx-editor', 2);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const database = request.result;
          const transaction = database.transaction('recovery-snapshots', 'readonly');
          const read = transaction.objectStore('recovery-snapshots').getAll();
          transaction.oncomplete = () => { database.close(); resolve(Array.from(new Uint8Array(read.result[0].buffer))); };
          transaction.onabort = () => { database.close(); reject(transaction.error); };
        };
      });
      return { errorName, bytes };
    });
    expect(result).toEqual({ errorName: 'VersionError', bytes: [7] });
  } finally {
    await page.evaluate(() => (window as unknown as { closeUpgradeTestConnection: () => void }).closeUpgradeTestConnection());
    await secondTab.close();
  }
});

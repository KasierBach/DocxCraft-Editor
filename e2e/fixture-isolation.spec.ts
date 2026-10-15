import JSZip from 'jszip';

import { createDocxFixture, expect, openSavedDocument, test, withDocuments } from './fixtures/documents';

test('saved-document readiness rejects a different identity even when the native body matches', async ({ page, documents }) => {
  const document = await documents.create(documents.name('Actual identity'), 'Body alone does not establish identity');
  await expect(openSavedDocument(page, { ...document, name: 'Not the intended document.docx' }, 'Body alone does not establish identity'))
    .rejects.toThrow(/toHaveValue/);
});

test('saved-document readiness rejects failed content instead of accepting the sample', async ({ page, documents }) => {
  const document = await documents.create(documents.name('Unavailable content'), 'Unavailable intended native body');
  let entered!: () => void;
  const requested = new Promise<void>((resolve) => { entered = resolve; });
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route(`**/api/documents/${document.id}/content*`, async (route) => {
    entered();
    await held;
    await route.fulfill({ status: 404, json: { message: 'Document not found.' } });
  });
  const rejected = expect(openSavedDocument(page, document, 'Unavailable intended native body')).rejects.toThrow(/toHaveValue/);
  try {
    await requested;
    // Start the toast check at the injected failure, not during cold navigation.
    const alert = expect(page.getByRole('alert').filter({ hasText: 'Document not found.' })).toBeVisible();
    release();
    await Promise.all([rejected, alert]);
    await expect(page.locator('.ProseMirror').first()).not.toContainText('Unavailable intended native body');
  } finally { release(); }
});

test('saved-document readiness rejects another body when two documents have the same name', async ({ page, documents }) => {
  const name = documents.name('Readiness same-name');
  const first = await documents.create(name, 'Intended document A body');
  await documents.create(name, 'Other document B body');
  await expect(openSavedDocument(page, first, 'Other document B body')).rejects.toThrow(/toContainText/);
  await expect(page.getByRole('textbox', { name: 'Document name', exact: true })).toHaveValue(name);
  await expect(page.locator('.ProseMirror').first()).toContainText('Intended document A body');
});

test('DOCX fixture preserves XML-like Vietnamese text without creating markup', async () => {
  const zip = await JSZip.loadAsync(await createDocxFixture('Điểm <7 & "đạt">'));
  expect(await zip.file('word/document.xml')!.async('string')).toContain('Điểm &lt;7 &amp; &quot;đạt&quot;&gt;');
});

test('fixture owns only its created IDs', async ({ request, documents }) => {
  const name = documents.name('same-name');
  const unrelated = await documents.create(name, 'Unrelated document');
  let ownedId = '';
  await withDocuments(request, async (owned) => {
    ownedId = (await owned.create(name, 'Owned document')).id;
    expect(ownedId).not.toBe(unrelated.id);
  });
  expect((await request.get(`/api/documents/${ownedId}/content`)).status()).toBe(404);
  const surviving = await request.get(`/api/documents/${unrelated.id}/content`);
  expect(surviving.status()).toBe(200);
  const zip = await JSZip.loadAsync(await surviving.body());
  expect(await zip.file('word/document.xml')!.async('string')).toContain('Unrelated document');
});

test('failed test cleanup runs for every owned ID', async ({ request, documents }) => {
  const ids: string[] = [];
  await expect(withDocuments(request, async (owned) => {
    ids.push((await owned.create(documents.name('failed-first'), 'First')).id);
    ids.push((await owned.create(documents.name('failed-second'), 'Second')).id);
    throw new Error('deliberate action failure');
  })).rejects.toThrow('deliberate action failure');
  for (const id of ids) {
    expect((await request.get(`/api/documents/${id}/content`)).status()).toBe(404);
  }
});

test('same-name documents do not cross-select', async ({ page, documents }) => {
  const name = documents.name('same-name');
  const first = await documents.create(name, 'Only document A');
  const second = await documents.create(name, 'Only document B');
  await openSavedDocument(page, second, 'Only document B');
  await expect(page.locator('.editor-panel')).not.toContainText('Only document A');
  await openSavedDocument(page, first, 'Only document A');
  await expect(page.locator('.editor-panel')).not.toContainText('Only document B');
});

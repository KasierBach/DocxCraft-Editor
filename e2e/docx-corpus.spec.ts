import { readFile } from 'node:fs/promises';
import JSZip from 'jszip';
import { createCorpusDocx, DOCX_CORPUS } from './fixtures/docx-corpus';
import { expect, test } from './fixtures/documents';

const MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

for (const fixture of DOCX_CORPUS) {
  test(`F02/F11: ${fixture.name} survives actual SDK save, export and reimport`, async ({ page, request, documents }) => {
    const name = documents.name(fixture.name);
    await page.goto('/app');
    await page.locator('input[type="file"][aria-label="Open .docx from computer"]').setInputFiles({ name, mimeType: MIME, buffer: await createCorpusDocx(fixture.body) });
    await expect(page.getByRole('textbox', { name: 'Document name' })).toHaveValue(name);
    const editor = page.locator('.ProseMirror').first();
    await expect(editor).toBeVisible();
    for (const text of fixture.texts) await expect(editor).toContainText(text);
    // ProseMirror also inserts an empty separator img after inline nodes.
    // Count actual SDK media nodes, independently verified in OOXML below.
    await expect(editor.locator('img.docx-image')).toHaveCount(fixture.images);
    await expect(editor.locator('table')).toHaveCount(fixture.tables);

    const saved = page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/documents');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    const response = await saved;
    expect(response.status()).toBe(201);
    const created = await response.json() as { id: string };
    documents.own(created.id);
    await expect.poll(() => new URL(page.url()).searchParams.get('documentId')).toBe(created.id);

    const persisted = await request.get(`http://127.0.0.1:4175/api/documents/${created.id}/content`);
    expect(persisted.status()).toBe(200);
    const persistedZip = await JSZip.loadAsync(await persisted.body());
    const xml = await persistedZip.file('word/document.xml')!.async('string');
    for (const text of fixture.texts) expect(xml).toContain(text);
    expect(xml.match(/<w:drawing[\s>]/g) ?? []).toHaveLength(fixture.images);
    expect(xml.match(/<w:tbl[\s>]/g) ?? []).toHaveLength(fixture.tables);
    if (fixture.merged) expect(xml).toMatch(/<w:gridSpan\b[^>]*w:val="2"/);
    if (fixture.linked) {
      expect(xml).toMatch(/<w:pStyle\b[^>]*w:val="Heading1"/);
      expect(xml).toMatch(/<w:b(?:\s|\/|>)/);
      expect(await persistedZip.file('word/_rels/document.xml.rels')!.async('string')).toContain('https://example.com/reference?q=contract');
    }

    await page.evaluate(() => {
      const original = URL.createObjectURL;
      Object.assign(window, { restoreCorpusDownloadObserver: () => { URL.createObjectURL = original; } });
      URL.createObjectURL = (blob) => {
        if (blob instanceof Blob) Object.assign(window, { corpusDownloadMime: blob.type });
        return original(blob);
      };
    });
    try {
      const [download] = await Promise.all([
        page.waitForEvent('download'),
        (async () => {
          await page.getByRole('button', { name: 'Export', exact: true }).click();
          await page.getByRole('menuitem', { name: 'Export .docx', exact: true }).click();
        })(),
      ]);
      expect(download.suggestedFilename()).toBe(name);
      expect(await page.evaluate(() => (window as unknown as { corpusDownloadMime?: string }).corpusDownloadMime)).toBe(MIME);
      const filePath = await download.path();
      expect(filePath).not.toBeNull();
      const exported = await readFile(filePath!);
      const exportedZip = await JSZip.loadAsync(exported);
      const exportedXml = await exportedZip.file('word/document.xml')!.async('string');
      for (const text of fixture.texts) expect(exportedXml).toContain(text);
      expect(exportedXml.match(/<w:drawing[\s>]/g) ?? []).toHaveLength(fixture.images);
      expect(exportedXml.match(/<w:tbl[\s>]/g) ?? []).toHaveLength(fixture.tables);
      await page.locator('input[type="file"][aria-label="Open .docx from computer"]').setInputFiles({ name: `Reimport ${name}`, mimeType: MIME, buffer: exported });
      await expect(page.getByRole('textbox', { name: 'Document name' })).toHaveValue(`Reimport ${name}`);
      for (const text of fixture.texts) await expect(editor).toContainText(text);
      await expect(editor.locator('img.docx-image')).toHaveCount(fixture.images);
      await expect(editor.locator('table')).toHaveCount(fixture.tables);
    } finally {
      if (!page.isClosed()) await page.evaluate(() => (window as unknown as { restoreCorpusDownloadObserver: () => void }).restoreCorpusDownloadObserver());
    }
  });
}

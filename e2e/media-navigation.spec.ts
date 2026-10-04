import { createCorpusDocx, DOCX_CORPUS } from './fixtures/docx-corpus';
import { expect, test } from './fixtures/documents';

const secondImage = DOCX_CORPUS[2].body.replaceAll('Synthetic image 1', 'Synthetic image 2').replaceAll('id="1"', 'id="2"').replace('<w:p>', '<w:p><w:pPr><w:pageBreakBefore/></w:pPr>');

for (const fixture of [
  { name: 'image-only-two-pages', body: DOCX_CORPUS[2].body + secondImage },
  { name: 'table-and-similar-images', body: DOCX_CORPUS[3].body.replace('</w:tbl>', '</w:tbl><w:p><w:pPr><w:pageBreakBefore/></w:pPr></w:p>') },
]) {
  test(`F22: media click reaches the intended image in ${fixture.name}`, async ({ page, documents }) => {
    await page.goto('/app');
    await page.locator('input[type="file"][aria-label="Open .docx from computer"]').setInputFiles({ name: documents.name(fixture.name), mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: await createCorpusDocx(fixture.body) });
    // Observe rendered layout, not the SDK's off-screen input or its separator.
    const target = page.locator('.editor-panel img[alt="Synthetic image 2"]');
    const inViewport = async () => target.evaluateAll((images) => {
      const panel = document.querySelector('.editor-panel')!.getBoundingClientRect();
      return images.some((image) => {
        const box = image.getBoundingClientRect();
        return box.width > 0 && box.height > 0 && box.left >= panel.left && box.top >= panel.top && box.bottom <= panel.bottom;
      });
    });
    await expect.poll(() => target.count()).toBeGreaterThan(0);
    expect(await inViewport()).toBe(false);
    if (test.info().project.name === 'mobile-chromium') await page.getByRole('button', { name: 'Show document details', exact: true }).click();
    await page.locator('.media-list').getByRole('button', { name: /Synthetic image 2/ }).click();
    if (test.info().project.name === 'mobile-chromium') await page.getByRole('button', { name: 'Close document details', exact: true }).click();
    await expect.poll(inViewport).toBe(true);
    // Both positions have identical PNG bytes. The second target's actual
    // geometry must change; selecting the first image cannot pass this proof.
    const firstVisible = await page.locator('.editor-panel img[alt="Synthetic image 1"]').evaluateAll((images) => {
      const panel = document.querySelector('.editor-panel')!.getBoundingClientRect();
      return images.some((image) => {
        const box = image.getBoundingClientRect();
        return box.left >= panel.left && box.top >= panel.top && box.bottom <= panel.bottom;
      });
    });
    expect(firstVisible).toBe(false);
  });
}

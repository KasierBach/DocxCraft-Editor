import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/documents';

test.describe('first visit', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test('keeps keyboard focus inside onboarding and dismisses it with Escape', async ({ page }) => {
    await page.goto('/app');
    const tour = page.getByRole('dialog', { name: 'Welcome to DOCX Workspace' });
    const skip = tour.getByRole('button', { name: 'Skip', exact: true });
    const next = tour.getByRole('button', { name: 'Next', exact: true });
    await expect(skip).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(next).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(skip).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(tour).toBeHidden();
    await page.reload();
    await expect(page.locator('.layout-page').first()).toBeVisible();
    await expect(tour).toBeHidden();
  });
});

test('keeps focus inside Documentation, restores its trigger, and preserves edits', async ({ page }) => {
  await page.goto('/app');
  const editor = page.locator('.ProseMirror[contenteditable="true"]').first();
  await expect(editor).toContainText('Docx Editor Scroll Demo');
  await editor.focus();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.insertText('Bản nháp trong Documentation');
  await expect(editor).toContainText('Bản nháp trong Documentation');

  const trigger = page.getByRole('button', { name: 'More actions', exact: true });
  await trigger.focus();
  await page.keyboard.press('Enter');
  await page.getByRole('menuitem', { name: 'Documentation', exact: true }).focus();
  await page.keyboard.press('Enter');

  const dialog = page.getByRole('dialog', { name: 'Information page' });
  const first = dialog.getByRole('button', { name: 'Copy command to clipboard' }).first();
  const last = dialog.getByRole('button', { name: /Back to home/ });
  await expect(first).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(last).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(first).toBeFocused();
  await page.keyboard.press('ControlOrMeta+P');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('dialog', { name: 'Command palette' })).toBeHidden();
  await expect(trigger).toBeFocused();
  await expect(editor).toContainText('Bản nháp trong Documentation');
});

test('moves focus to the assistant and restores its shortcut when it closes', async ({ page, isMobile }) => {
  test.skip(isMobile, 'Desktop exercises the SDK toolbar trigger.');
  await page.goto('/app');
  const trigger = page.getByRole('button', { name: 'Open assistant', exact: true });
  const panel = page.getByTestId('agent-panel');
  await expect(panel).toHaveAttribute('inert', '');
  await trigger.focus();
  await page.keyboard.press('Enter');
  const close = panel.getByRole('button', { name: 'Close assistant', exact: true });
  await expect(close).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(trigger).toBeFocused();
  await expect(panel).toHaveAttribute('inert', '');
});

for (const colorScheme of ['light', 'dark'] as const) {
  test(`editor UI passes Axe WCAG A/AA checks in ${colorScheme} mode`, async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'chromium', 'Desktop Chromium owns the shared Axe check.');
    await page.emulateMedia({ colorScheme });
    await page.goto('/app');
    await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
    await expect(page.locator('.layout-page').first()).toBeVisible();
    const anchor = page.locator('.anchor-button').first();
    await anchor.click();
    await expect(anchor).toHaveAttribute('data-active', 'true');
    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
      .analyze();
    expect(results.violations.map(({ id, nodes }) => ({ id, targets: nodes.map(({ target }) => target) }))).toEqual([]);
  });
}

function paperFitsViewport(page: Page) {
  return page.locator('.docx-editor__scroll-container').evaluate((element) => {
    const paper = element.querySelector('.layout-page')?.getBoundingClientRect();
    if (!paper) return false;
    const viewport = element.getBoundingClientRect();
    return paper.width >= viewport.width * 0.85 &&
      paper.left >= viewport.left - 1 && paper.right <= viewport.right + 1 &&
      document.documentElement.scrollWidth === window.innerWidth;
  });
}

test('fits paper on phones, supports touch editing, and preserves manual zoom', async ({ page, isMobile, documents }) => {
  test.skip(!isMobile, 'Requires a touch viewport.');
  await page.setViewportSize({ width: 393, height: 852 });
  await page.goto('/app');
  const paper = page.locator('.layout-page').first();
  await expect(paper).toBeVisible();
  await expect.poll(() => paperFitsViewport(page)).toBe(true);

  await paper.locator('.layout-line').filter({ hasText: 'Docx Editor Scroll Demo' }).first().tap();
  const editor = page.locator('.ProseMirror[contenteditable="true"]').first();
  await expect(editor).toBeFocused();
  await page.keyboard.press('End');
  await page.keyboard.insertText(' — hồi quy mobile');
  await expect(editor).toContainText('hồi quy mobile');
  await page.keyboard.press('Shift+ArrowLeft');
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe('e');
  await expect.poll(() => paperFitsViewport(page)).toBe(true);

  const saved = page.waitForResponse((response) => response.request().method() === 'POST' &&
    new URL(response.url()).pathname === '/api/documents');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  const response = await saved;
  expect(response.status()).toBe(201);
  documents.own((await response.json() as { id: string }).id);
  await expect(page.getByText('Edited', { exact: true })).toBeHidden();
  await expect(editor).toContainText('hồi quy mobile');

  await page.setViewportSize({ width: 320, height: 740 });
  await expect.poll(() => paperFitsViewport(page)).toBe(true);
  await page.setViewportSize({ width: 740, height: 393 });
  await expect.poll(() => paperFitsViewport(page)).toBe(true);
  await page.setViewportSize({ width: 1024, height: 740 });
  await expect(page.getByLabel('Zoom: 100%', { exact: true })).toBeVisible();

  await page.setViewportSize({ width: 393, height: 852 });
  await expect.poll(() => paperFitsViewport(page)).toBe(true);
  await page.getByRole('button', { name: 'Zoom in', exact: true }).click();
  await expect(page.getByLabel('Zoom: 50%', { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 320, height: 740 });
  await expect(page.locator('.editor-host')).not.toHaveAttribute('data-fit-width');
  await expect(page.getByLabel('Zoom: 50%', { exact: true })).toBeVisible();
});

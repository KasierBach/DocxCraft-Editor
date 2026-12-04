import { WEB_ORIGIN } from './fixtures/apiOrigin';
import { expect, test } from './fixtures/documents';

test('browser setup does not restore an app origin before navigation or seed another origin', async ({ context, page }) => {
  const before = await context.storageState();
  expect(before.origins.find(({ origin }) => origin === WEB_ORIGIN)).toBeUndefined();
  await page.route('http://other.test/**', (route) => route.fulfill({
    contentType: 'text/html', body: '<p>Other origin</p>',
  }));
  await page.goto('http://other.test/');
  expect(await page.evaluate(() => localStorage.getItem('docxcraft:onboarded'))).toBeNull();
  await page.goto('/app');
  await expect(page.getByRole('heading', { name: 'DOCX Workspace' })).toBeVisible();
  await expect(page.getByRole('dialog')).toBeHidden();
});

test('ordinary setup precedes the app but never reseeds onboarding after reload', async ({ page }) => {
  await page.goto('/app');
  await expect(page.getByRole('heading', { name: 'DOCX Workspace' })).toBeVisible();
  await expect(page.getByRole('dialog')).toBeHidden();
  expect(await page.evaluate(() => localStorage.getItem('docxcraft:onboarded'))).toBe('done');
  await page.evaluate(() => localStorage.removeItem('docxcraft:onboarded'));
  await page.reload();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByRole('dialog')).toContainText('1 / 3');
});

test('context-created tabs share user changes without restoring the setup marker', async ({ context }) => {
  const first = await context.newPage();
  await first.goto('/app');
  await expect(first.getByRole('heading', { name: 'DOCX Workspace' })).toBeVisible();
  await expect(first.getByRole('dialog')).toBeHidden();
  await first.evaluate(() => localStorage.removeItem('docxcraft:onboarded'));
  const second = await context.newPage();
  await second.goto('/app');
  await expect(second.getByRole('dialog')).toBeVisible();
  expect(await second.evaluate(() => localStorage.getItem('docxcraft:onboarded'))).toBeNull();
});

test('an interrupted first document cannot reseed onboarding on its immediate redirect', async ({ page }) => {
  await page.route('**/seed-before-load', (route) => route.fulfill({
    contentType: 'text/html',
    body: `<script>
      const firstSeed = localStorage.getItem('docxcraft:onboarded');
      localStorage.removeItem('docxcraft:onboarded');
      location.replace('/app?firstSeed=' + firstSeed);
    </script>`,
  }));
  await page.goto('/seed-before-load', { waitUntil: 'commit' });
  await page.waitForURL('**/app?firstSeed=done');
  await expect(page.getByRole('dialog')).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('docxcraft:onboarded'))).toBeNull();
});

test.describe('explicit visitor state', () => {
  test.use({ storageState: {
    cookies: [{ name: 'visitor', value: 'custom', domain: '127.0.0.1', path: '/',
      expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' }],
    origins: [{ origin: WEB_ORIGIN, localStorage: [
      { name: 'docxcraft:onboarded', value: 'pending' },
      { name: 'custom-marker', value: 'preserved' },
    ] }],
  } });

  test('custom storage and cookies are not replaced by ordinary onboarding defaults', async ({ page, context }) => {
    await page.goto('/app');
    await expect(page.getByRole('dialog')).toBeVisible();
    expect(await page.evaluate(() => ({
      onboarding: localStorage.getItem('docxcraft:onboarded'),
      custom: localStorage.getItem('custom-marker'),
    }))).toEqual({ onboarding: 'pending', custom: 'preserved' });
    expect((await context.cookies()).find(({ name }) => name === 'visitor')?.value).toBe('custom');
  });
});

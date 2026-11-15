import { randomUUID } from 'node:crypto';

import type { APIRequestContext, Page } from '@playwright/test';

import { expect, test } from './fixtures/browser';
import { API_BASE, purgeOwned, signIn } from './fixtures/hosted-auth';

// The AI panel journey exercises the real gateway against the hosted server's
// local SSE stub; it runs on chromium like the other panel-driven suites.
test.skip(({ browserName }) => browserName !== 'chromium', 'AI panel journey runs on chromium');

test.describe('AI workflow through the hosted gateway', () => {
  const ownedIds = new Set<string>();

  test.afterEach(async ({ context }) => {
    await purgeOwned(context, ownedIds);
    ownedIds.clear();
  });

  async function enableAi(context: { request: APIRequestContext }) {
    const response = await context.request.patch(`${API_BASE}/api/ai/settings`, {
      data: { enabled: true, provider: 'openai-compatible', model: 'stub-model', baseUrl: null },
    });
    expect(response.status()).toBe(200);
  }

  async function openAssistant(page: Page) {
    await page.goto('/app');
    await expect(page.getByRole('textbox', { name: 'Document name', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'More actions' }).click();
    await page.getByRole('menuitem', { name: 'AI assistant' }).click();
    await expect(page.getByRole('region', { name: 'AI assistant' })).toBeVisible();
  }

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

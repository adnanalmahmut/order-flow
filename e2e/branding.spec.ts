import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test, type Locator, type Page } from '@playwright/test';

import { expectNoAxeViolations, SEEDED_PASSWORD, signIn } from './support/auth';
import { ADMIN, MERCHANT, SHOP } from './support/stack';

const CANONICAL = createHash('sha256')
  .update(
    readFileSync(join(import.meta.dirname, '../packages/ui/assets/logo.png')),
  )
  .digest('hex');

/** The logo rendered from the shared asset, loaded at its intrinsic 631x250 size. */
async function expectLogo(logo: Locator) {
  await expect(logo).toBeVisible();
  await expect(logo).toHaveAttribute('src', '/brand/logo.png');
  const size = await logo.evaluate((img: HTMLImageElement) => [
    img.naturalWidth,
    img.naturalHeight,
  ]);
  expect(size).toEqual([631, 250]);
}

async function expectSignInModal(page: Page) {
  await page.getByRole('button', { name: 'Sign in' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Sign in' });
  await expectLogo(dialog.locator('img[data-slot="logo"]'));
  // Dialog proportions: an XL dialog with a narrow content column.
  const box = (await dialog.boundingBox())!;
  expect(box.width).toBeGreaterThan(600);
  await expectNoAxeViolations(page);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
}

test('every application serves the canonical logo', async ({ request }) => {
  for (const origin of [SHOP, MERCHANT, ADMIN]) {
    const response = await request.get(`${origin}/brand/logo.png`, {
      ignoreHTTPSErrors: true,
    });
    expect(response.status(), origin).toBe(200);
    expect(
      createHash('sha256')
        .update(await response.body())
        .digest('hex'),
      origin,
    ).toBe(CANONICAL);
  }
});

test('the storefront shows the logo in the header, footer and sign-in modal', async ({
  page,
}) => {
  await page.goto(SHOP);
  await expectLogo(
    page.locator('[data-slot="site-header"] img[data-slot="logo"]'),
  );
  await expectLogo(
    page.getByRole('contentinfo').locator('img[data-slot="logo"]'),
  );
  await expect(
    page.getByRole('link', { name: 'OrderFlow home' }).first(),
  ).toHaveAttribute('href', '/');
  await expectSignInModal(page);
});

test('the merchant and admin applications show the logo on entry, in the modal and in the sidebar', async ({
  page,
}) => {
  for (const [origin, email] of [
    [MERCHANT, 'north@orderflow.test'],
    [ADMIN, 'admin@orderflow.test'],
  ] as const) {
    await page.goto(origin);
    await expectLogo(page.locator('header img[data-slot="logo"]').first());
    await expectSignInModal(page);
    await page.getByRole('button', { name: 'Sign in' }).first().click();
    await signIn(page, email, SEEDED_PASSWORD);
    await page.goto(origin);
    await page.waitForLoadState('networkidle');
    await expectLogo(page.locator('aside img[data-slot="logo"]'));
  }
});

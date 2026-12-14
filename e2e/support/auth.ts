import AxeBuilder from '@axe-core/playwright';
import { expect, type Page } from '@playwright/test';

import { markAuthLimitReached, paceAuth } from './auth-pacing';
import { waitForMailLink } from './mail';

export const PASSWORD = 'Correct-Horse-9-Battery';
/** Seeded by `pnpm dev:seed`. */
export const SEEDED_PASSWORD = 'OrderFlow-Demo-2026';

/**
 * Audits the page once finite animations and transitions have settled, so
 * contrast is measured on final colors rather than mid fade (dialogs, toasts).
 * Endless animations, such as the storefront ticker, are not waited for.
 */
export async function expectNoAxeViolations(page: Page) {
  await page
    .waitForFunction(
      () =>
        document
          .getAnimations()
          .every(
            (animation) =>
              animation.playState !== 'running' ||
              animation.effect?.getTiming().iterations === Infinity,
          ),
      undefined,
      { timeout: 5_000 },
    )
    .catch(() => undefined);
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  expect(
    violations.map(
      (v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`,
    ),
  ).toEqual([]);
}

/** Registers through the modal and follows the real emailed link. */
export async function signUpAndVerify(
  page: Page,
  origin: string,
  name: string,
  email: string,
) {
  await page.goto(origin);
  await page.getByRole('button', { name: 'Create account' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Create your account' });
  await dialog.getByLabel('Full name').fill(name);
  await dialog.getByLabel('Email').fill(email);
  await dialog.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await paceAuth('sign-up');
  await dialog.getByRole('button', { name: 'Create account' }).click();
  await expect(
    page.getByRole('dialog', { name: 'Check your inbox' }),
  ).toContainText(email);
  await page.goto(await waitForMailLink(email, 'Verify'));
  await expect(page).toHaveURL(`${origin}/`);
  await expect(page.getByRole('dialog', { name: 'Sign in' })).toContainText(
    'Your email address is verified',
  );
}

/**
 * Fills the open sign-in modal. Requests are paced to stay within Better
 * Auth's limits; a 429 from another source is still waited out like a person
 * would, and surfaces as a console error in tests that assert none.
 */
export async function signIn(page: Page, email: string, password = PASSWORD) {
  const dialog = page.getByRole('dialog', { name: 'Sign in' });
  await dialog.getByLabel('Email').fill(email);
  await dialog.getByLabel('Password', { exact: true }).fill(password);
  for (let attempt = 0; attempt < 3; attempt++) {
    await paceAuth('sign-in');
    await dialog.getByRole('button', { name: 'Sign in' }).click();
    const limited = dialog
      .getByRole('alert')
      .filter({ hasText: 'Too many attempts' });
    await Promise.race([
      dialog.waitFor({ state: 'hidden' }),
      limited.waitFor({ state: 'visible' }),
    ]);
    if (!(await limited.isVisible())) return;
    markAuthLimitReached('sign-in');
    await page.waitForTimeout(11_000);
  }
  await expect(dialog).toBeHidden();
}

/** Opens the modal from the page's Sign in button and signs in. */
export async function signInFromHeader(
  page: Page,
  email: string,
  password: string,
) {
  await page.getByRole('button', { name: 'Sign in' }).first().click();
  await signIn(page, email, password);
}

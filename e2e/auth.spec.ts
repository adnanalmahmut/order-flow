import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

import { edgeRequest } from './support/edge-request';
import { waitForMailLink } from './support/mail';
import { ADMIN, MERCHANT, SHOP, uniqueEmail } from './support/stack';

const PASSWORD = 'Correct-Horse-9-Battery';

async function expectNoAxeViolations(page: Page) {
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  expect(
    violations.map(
      (v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`,
    ),
  ).toEqual([]);
}

async function signUpAndVerify(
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
  await dialog.getByRole('button', { name: 'Create account' }).click();
  await expect(
    page.getByRole('dialog', { name: 'Check your inbox' }),
  ).toContainText(email);

  // The real verification link from the captured email (no database edits).
  const link = await waitForMailLink(email, 'Verify');
  await page.goto(link);
  await expect(page).toHaveURL(`${origin}/`);
  const signIn = page.getByRole('dialog', { name: 'Sign in' });
  await expect(signIn).toContainText('Your email address is verified');
  return signIn;
}

async function signIn(page: Page, email: string, password = PASSWORD) {
  const dialog = page.getByRole('dialog', { name: 'Sign in' });
  await dialog.getByLabel('Email').fill(email);
  await dialog.getByLabel('Password', { exact: true }).fill(password);
  // Every test shares one client address, so Better Auth's sign-in rate limit
  // (a real control, kept on) can trip; wait it out as a person would.
  for (let attempt = 0; attempt < 3; attempt++) {
    await dialog.getByRole('button', { name: 'Sign in' }).click();
    const limited = dialog
      .getByRole('alert')
      .filter({ hasText: 'Too many attempts' });
    await expect(dialog.or(limited)).toBeVisible();
    await Promise.race([
      dialog.waitFor({ state: 'hidden' }),
      limited.waitFor({ state: 'visible' }),
    ]);
    if (!(await limited.isVisible())) return;
    await page.waitForTimeout(11_000);
  }
  await expect(dialog).toBeHidden();
}

test('sign-up, email verification, sign-in and sign-out through the modal', async ({
  page,
}) => {
  const email = uniqueEmail('shopper');
  const consoleErrors: string[] = [];
  page.on(
    'console',
    (message) =>
      message.type() === 'error' && consoleErrors.push(message.text()),
  );

  await signUpAndVerify(page, SHOP, 'Ada Shopper', email);
  await expectNoAxeViolations(page);
  await signIn(page, email);
  await expect(
    page.getByRole('button', { name: 'Account menu for Ada Shopper' }),
  ).toBeVisible();

  // The session cookie is host-only, HttpOnly and never readable by scripts.
  const cookies = await page.context().cookies(SHOP);
  const session = cookies.find((c) => c.name.startsWith('__Host-'));
  expect(session).toMatchObject({
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
    path: '/',
  });
  expect(await page.evaluate(() => document.cookie)).not.toContain(
    'session_token',
  );
  const body = await page.evaluate(() =>
    fetch('/api/auth/get-session').then((r) => r.text()),
  );
  expect(body).toContain('Ada Shopper');
  expect(body).not.toMatch(/"token"/);

  // The session survives a reload; other applications do not see it.
  await page.reload();
  await expect(
    page.getByRole('button', { name: 'Account menu for Ada Shopper' }),
  ).toBeVisible();
  expect(
    (await page.context().cookies(ADMIN)).filter((c) =>
      c.name.startsWith('__Host-'),
    ),
  ).toEqual([]);

  await page
    .getByRole('button', { name: 'Account menu for Ada Shopper' })
    .click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
  expect(consoleErrors).toEqual([]);
});

test('an unverified account is sent back to the inbox step', async ({
  page,
}) => {
  const email = uniqueEmail('unverified');
  await page.goto(SHOP);
  await page.getByRole('button', { name: 'Create account' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Create your account' });
  await dialog.getByLabel('Full name').fill('Una Verified');
  await dialog.getByLabel('Email').fill(email);
  await dialog.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await dialog.getByRole('button', { name: 'Create account' }).click();
  await page
    .getByRole('dialog', { name: 'Check your inbox' })
    .getByRole('button', { name: 'Back to sign in' })
    .click();
  await signInExpectingInbox(page, email);
});

async function signInExpectingInbox(page: Page, email: string) {
  const dialog = page.getByRole('dialog', { name: 'Sign in' });
  await dialog.getByLabel('Email').fill(email);
  await dialog.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await dialog.getByRole('button', { name: 'Sign in' }).click();
  await expect(
    page.getByRole('dialog', { name: 'Check your inbox' }),
  ).toContainText('Verify your email address first');
}

test('password reset by email revokes existing sessions', async ({
  browser,
}) => {
  const email = uniqueEmail('reset');
  const first = await browser.newPage();
  await signUpAndVerify(first, SHOP, 'Rae Reset', email);
  await signIn(first, email);

  const second = await browser.newPage();
  await second.goto(SHOP);
  await second.getByRole('button', { name: 'Sign in' }).click();
  await second
    .getByRole('dialog', { name: 'Sign in' })
    .getByRole('button', { name: 'Forgot password?' })
    .click();
  const forgot = second.getByRole('dialog', { name: 'Reset your password' });
  await forgot.getByLabel('Email').fill(email);
  await forgot.getByRole('button', { name: 'Send reset link' }).click();
  await expect(
    second.getByRole('dialog', { name: 'Check your inbox' }),
  ).toContainText(email);

  const link = await waitForMailLink(email, 'Reset');
  await second.goto(link);
  // The one-time token is removed from the address bar immediately.
  await expect(second).toHaveURL(`${SHOP}/`);
  const reset = second.getByRole('dialog', { name: 'Choose a new password' });
  await reset
    .getByLabel('New password', { exact: true })
    .fill('New-Horse-7-Battery');
  await reset.getByLabel('Confirm new password').fill('New-Horse-7-Battery');
  await reset.getByRole('button', { name: 'Update password' }).click();
  await second
    .getByRole('dialog', { name: 'Password updated' })
    .getByRole('button', { name: 'Sign in' })
    .click();
  await signIn(second, email, 'New-Horse-7-Battery');

  // The session from before the reset was revoked by the API.
  const stale = await first.evaluate(() =>
    fetch('/api/auth/get-session').then((r) => r.text()),
  );
  expect(stale).toBe('null');
  await first.close();
  await second.close();
});

test('the admin console shows only an access screen to visitors and non-administrators', async ({
  page,
}) => {
  await page.goto(ADMIN);
  await expect(
    page.getByRole('heading', { name: 'OrderFlow Admin' }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Create account' }),
  ).toHaveCount(0);
  await expectNoAxeViolations(page);

  const email = uniqueEmail('not-admin');
  await signUpAndVerify(page, SHOP, 'Nora Customer', email);
  await page.goto(ADMIN);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await signIn(page, email);
  await expect(page.getByRole('heading', { name: 'No access' })).toBeVisible();
  await expect(
    page.getByText(`${email} is not a platform administrator`),
  ).toBeVisible();
  await expect(
    page.getByRole('navigation', { name: 'Admin navigation' }),
  ).toHaveCount(0);
});

test('the merchant entry offers sign-in and account creation', async ({
  page,
}) => {
  await page.goto(MERCHANT);
  await expect(
    page.getByRole('heading', { name: 'Sell on OrderFlow' }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('dialog', { name: 'Sign in' })).toBeVisible();
  await expectNoAxeViolations(page);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeFocused();
});

test('requests from a foreign origin and server-only endpoints are refused at the proxy', async () => {
  const json = { 'content-type': 'application/json' };
  // Better Auth checks the origin of requests that carry a session cookie.
  const forged = await edgeRequest(`${SHOP}/api/auth/sign-out`, {
    method: 'POST',
    headers: {
      ...json,
      origin: 'https://evil.example',
      cookie: '__Host-custom_session_token=forged',
    },
    body: '{}',
  });
  expect(forged.status).toBe(403);
  const crossSite = await edgeRequest(`${SHOP}/api/v1/cart/items`, {
    method: 'DELETE',
    headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
  });
  expect(crossSite.status).toBe(403);
  const webhook = await edgeRequest(`${SHOP}/api/webhooks/stripe`, {
    method: 'POST',
    headers: json,
    body: '{}',
  });
  expect(webhook.status).toBe(404);
});

test('a spoofed X-Forwarded-For does not escape per-client rate limits', async () => {
  // Better Auth limits sign-in attempts per client address. If the spoofed
  // header were trusted, every attempt would count against a different
  // address and never be limited.
  const statuses: number[] = [];
  for (let attempt = 0; attempt < 12; attempt++) {
    const response = await edgeRequest(`${SHOP}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: SHOP,
        'x-forwarded-for': `198.51.100.${attempt + 1}`,
        'x-real-ip': `198.51.100.${attempt + 1}`,
      },
      body: JSON.stringify({
        email: 'nobody@example.test',
        password: 'wrong-password-1',
      }),
    });
    statuses.push(response.status);
  }
  expect(statuses).toContain(429);
});

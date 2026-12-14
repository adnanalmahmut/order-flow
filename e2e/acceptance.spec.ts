import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
} from '@playwright/test';

import { apiSession } from './support/api-session';
import {
  expectNoAxeViolations,
  PASSWORD,
  SEEDED_PASSWORD,
  signIn,
  signUpAndVerify,
} from './support/auth';
import { captureSimulatedPayment } from './support/payments';
import { ADMIN, MERCHANT, SHOP, uniqueEmail } from './support/stack';

// Full-stack acceptance test on the real local stack, one actor per browser
// context (separate cookie jars, as on separate devices). Requires
// `pnpm dev:seed` and the payment simulator (PAYMENTS_PROVIDER=simulated).

async function actor(browser: Browser): Promise<{
  context: BrowserContext;
  page: Page;
  errors: string[];
  clientErrors: string[];
}> {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  // Script errors, hydration errors, 5xx and failed requests are defects.
  // 4xx responses are recorded separately: some are the API's normal answer
  // (for example 404 for "no application yet").
  const errors: string[] = [];
  const clientErrors: string[] = [];
  page.on('console', (message) => {
    if (
      message.type() === 'error' &&
      !message.text().startsWith('Failed to load resource')
    )
      errors.push(`${page.url()}: ${message.text()}`);
  });
  page.on('pageerror', (error) =>
    errors.push(`${page.url()}: ${error.message}`),
  );
  page.on('requestfailed', (request) => {
    // Navigation cancels in-flight queries through their AbortSignal.
    const reason = request.failure()?.errorText;
    if (reason !== 'net::ERR_ABORTED')
      errors.push(`failed ${request.method()} ${request.url()}: ${reason}`);
  });
  page.on('response', (response) => {
    const { pathname } = new URL(response.url());
    if (response.status() >= 500)
      errors.push(
        `${response.status()} ${response.request().method()} ${pathname}`,
      );
    else if (response.status() >= 400)
      clientErrors.push(
        `${response.status()} ${response.request().method()} ${pathname}`,
      );
  });
  return { context, page, errors, clientErrors };
}

/** Waits for dev-server route compilation and Fast Refresh to settle before interacting. */
async function settled(page: Page) {
  await page.waitForLoadState('networkidle');
}

/** Stores this file published, suspended afterwards so repeated runs keep the public catalog small. */
const published: Array<{ email: string; organizationId: string }> = [];

test.afterEach(async ({ browser }) => {
  if (published.length === 0) return;
  const admin = await apiSession(browser, ADMIN, 'admin@orderflow.test');
  for (const { email, organizationId } of published.splice(0)) {
    const owner = await apiSession(browser, MERCHANT, email, PASSWORD);
    const store = await owner.ok<{ id: string; status: string }>(
      'GET',
      `/api/v1/organizations/${organizationId}/store`,
    );
    await owner.close();
    if (store.status === 'active')
      await admin.ok('POST', `/api/v1/admin/stores/${store.id}/suspend`, {});
  }
  await admin.close();
});

test('a merchant is onboarded, sells to a new customer across stores, and every role sees the result', async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const suffix = Date.now().toString(36);
  const storeName = `Lumen Works ${suffix}`;
  const productName = `Brass Desk Lamp ${suffix}`;
  const merchantEmail = uniqueEmail('lumen-owner');
  const shopperEmail = uniqueEmail('shopper');

  const merchant = await actor(browser);
  const admin = await actor(browser);
  const shopper = await actor(browser);

  // 1-3. Registration through the modal, real emailed verification, sign-in, application.
  await signUpAndVerify(merchant.page, MERCHANT, 'Lena Lumen', merchantEmail);
  await signIn(merchant.page, merchantEmail);
  await merchant.page.goto(MERCHANT);
  await expect(merchant.page).toHaveURL(`${MERCHANT}/apply`);
  await merchant.page.getByLabel('Store name').fill(storeName);
  await merchant.page
    .getByLabel('What do you sell?')
    .fill('Handmade brass lighting.');
  await merchant.page.getByLabel('Contact phone').fill('+49301234567');
  await merchant.page.getByRole('combobox', { name: 'Country' }).click();
  await merchant.page.getByRole('option', { name: 'Germany' }).click();
  await merchant.page
    .getByRole('button', { name: 'Submit application' })
    .click();
  await expect(merchant.page.getByText('Under review')).toBeVisible();

  // 4. Administrator approval.
  await admin.page.goto(ADMIN);
  await admin.page.getByRole('button', { name: 'Sign in' }).click();
  await signIn(admin.page, 'admin@orderflow.test', SEEDED_PASSWORD);
  await admin.page
    .getByRole('navigation', { name: 'Admin navigation' })
    .getByRole('link', { name: 'Applications' })
    .click();
  await admin.page
    .getByRole('table', { name: 'Merchant applications' })
    .getByRole('link', { name: storeName })
    .click();
  await expect(
    admin.page.getByRole('heading', { level: 1, name: storeName }),
  ).toBeVisible();
  await settled(admin.page);
  await admin.page.getByRole('button', { name: 'Approve' }).click();
  await admin.page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Approve' })
    .click();
  await expect(admin.page.getByText('Application approved')).toBeVisible();

  // 5-6. The provisioned workspace; store configuration and activation.
  await merchant.page.reload();
  await merchant.page.getByRole('link', { name: 'Open your store' }).click();
  await merchant.page.waitForURL(/\/o\/[^/]+$/);
  await expect(
    merchant.page.getByRole('heading', { level: 1, name: storeName }),
  ).toBeVisible();
  const workspace = merchant.page.url();
  const merchantNav = merchant.page.getByRole('navigation', {
    name: 'Merchant navigation',
  });
  await merchantNav.getByRole('link', { name: 'Store' }).click();
  await merchant.page
    .getByLabel('Description')
    .fill('Hand-finished brass lamps, made to order in Berlin.');
  await merchant.page.getByRole('button', { name: 'Save profile' }).click();
  await expect(merchant.page.getByText('Store profile saved')).toBeVisible();
  await settled(merchant.page);
  await merchant.page.getByRole('button', { name: 'Publish store' }).click();
  await merchant.page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Publish store' })
    .click();
  await expect(merchant.page.getByText('Your store is live')).toBeVisible();
  published.push({
    email: merchantEmail,
    organizationId: new URL(workspace).pathname.split('/')[2]!,
  });

  // 7. Product creation, publishing and stock.
  await merchantNav.getByRole('link', { name: 'Products' }).click();
  await merchant.page.getByRole('link', { name: 'New product' }).click();
  await merchant.page.getByLabel('Name').fill(productName);
  await merchant.page.getByLabel('SKU').fill(`LUMEN-${suffix.toUpperCase()}`);
  await merchant.page.getByLabel('Price (USD)').fill('30.00');
  await merchant.page.getByRole('combobox', { name: 'Category' }).click();
  await merchant.page.getByRole('option', { name: 'Home & Kitchen' }).click();
  await merchant.page
    .getByLabel('Description')
    .fill('A brass desk lamp with a linen shade.');
  await merchant.page.getByRole('button', { name: 'Create draft' }).click();
  await expect(
    merchant.page.getByText('Product created as a draft'),
  ).toBeVisible();
  await settled(merchant.page);
  await merchant.page.getByRole('button', { name: 'Publish product' }).click();
  await merchant.page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Publish' })
    .click();
  await expect(merchant.page.getByText('Product published')).toBeVisible();
  const productId = new URL(merchant.page.url()).pathname.split('/').at(-1)!;
  await merchant.page.goto(`${workspace}/inventory/${productId}`);
  await merchant.page.getByLabel('Quantity').fill('5');
  await merchant.page.getByLabel('Reason (optional)').fill('First batch');
  await merchant.page.getByRole('button', { name: 'Apply adjustment' }).click();
  await expect(merchant.page.getByText('Stock updated')).toBeVisible();

  // 8. Public discovery by a new customer.
  await signUpAndVerify(shopper.page, SHOP, 'Sam Shopper', shopperEmail);
  await signIn(shopper.page, shopperEmail);
  await shopper.page.goto(
    `${SHOP}/products?q=${encodeURIComponent('brass desk lamp')}`,
  );
  await shopper.page.getByRole('link', { name: productName }).click();
  await expect(
    shopper.page.getByRole('heading', { level: 1, name: productName }),
  ).toBeVisible();
  await expect(shopper.page.getByText(storeName).first()).toBeVisible();
  await expectNoAxeViolations(shopper.page);

  // 9. An authenticated cart across two stores.
  await shopper.page.getByRole('button', { name: 'Increase quantity' }).click();
  await shopper.page.getByRole('button', { name: 'Add to cart' }).click();
  await expect(
    shopper.page.getByText(`${productName} added to your cart`),
  ).toBeVisible();
  await shopper.page.goto(`${SHOP}/products?q=mug`);
  await shopper.page.getByRole('link', { name: 'Harbor Ceramic Mug' }).click();
  await shopper.page.getByRole('button', { name: 'Add to cart' }).click();
  await expect(
    shopper.page.getByText('Harbor Ceramic Mug added to your cart'),
  ).toBeVisible();
  await shopper.page.getByRole('link', { name: 'Cart, 3 items' }).click();
  await expect(
    shopper.page.getByRole('heading', { level: 2, name: storeName }),
  ).toBeVisible();
  await expect(
    shopper.page.getByRole('heading', { level: 2, name: 'Northwind Goods' }),
  ).toBeVisible();
  // 2 × $30.00 + $24.00, priced by the API.
  await expect(shopper.page.getByText('$84.00').first()).toBeVisible();

  // 10. Checkout and sandbox payment, confirmed by the provider.
  await shopper.page
    .getByRole('link', { name: 'Continue to checkout' })
    .click();
  await shopper.page.getByRole('button', { name: 'Place order' }).click();
  await expect(shopper.page).toHaveURL(
    /\/account\/orders\/[0-9a-f-]+\?placed=1/,
  );
  const checkoutId = new URL(shopper.page.url()).pathname.split('/').at(-1)!;
  await shopper.page.getByRole('button', { name: /^Pay / }).click();
  await expect(
    shopper.page.getByText('Payment started. Waiting for the payment provider'),
  ).toBeVisible();

  // While payment is pending, the merchant's stock is reserved, not yet consumed.
  await merchant.page.goto(`${workspace}/inventory/${productId}`);
  const stockFigure = (label: string) =>
    merchant.page
      .locator('dt', { hasText: label })
      .locator('xpath=following-sibling::dd');
  await expect(stockFigure('On hand')).toHaveText('5');
  await expect(stockFigure('Reserved')).toHaveText('2');

  await captureSimulatedPayment(checkoutId);
  await expect(
    shopper.page.getByText('Confirmed', { exact: true }),
  ).toBeVisible({ timeout: 60_000 });

  // 11. Order, payment and inventory state.
  await merchant.page.reload();
  await expect(stockFigure('On hand')).toHaveText('3');
  await expect(stockFigure('Reserved')).toHaveText('0');
  await expect(stockFigure('Available')).toHaveText('3');

  // 12. Merchant and platform views of the same order.
  await merchant.page.goto(`${workspace}/orders`);
  const merchantOrder = merchant.page
    .getByRole('table', { name: 'Orders' })
    .getByRole('row')
    .filter({ hasText: '$60.00' });
  await expect(merchantOrder).toHaveCount(1);
  await expect(merchantOrder.getByText('Confirmed')).toBeVisible();
  await merchantOrder.getByRole('link').click();
  await expect(merchant.page.getByText(productName)).toBeVisible();
  // The merchant sees only its own store's part of the order.
  await expect(merchant.page.getByText('Harbor Ceramic Mug')).toHaveCount(0);

  await admin.page.goto(`${ADMIN}/checkouts/${checkoutId}`);
  await expect(
    admin.page.getByRole('heading', {
      level: 1,
      name: `Order ${checkoutId.slice(0, 8).toUpperCase()}`,
    }),
  ).toBeVisible();
  await expect(
    admin.page.getByText('Confirmed', { exact: true }).first(),
  ).toBeVisible();
  await expect(admin.page.getByRole('link', { name: storeName })).toBeVisible();
  await expect(
    admin.page.getByRole('link', { name: 'Northwind Goods' }),
  ).toBeVisible();
  const payments = await apiSession(browser, ADMIN, 'admin@orderflow.test');
  const payment = (
    await payments.ok<{ items: Array<{ id: string; checkoutId: string }> }>(
      'GET',
      '/api/v1/admin/payments?limit=50',
    )
  ).items.find((p) => p.checkoutId === checkoutId)!;
  await payments.close();
  await admin.page.goto(`${ADMIN}/payments/${payment.id}`);
  await expect(
    admin.page.getByText('Captured', { exact: true }).first(),
  ).toBeVisible();
  await expect(admin.page.getByText('Applied to order').first()).toBeVisible();
  await expectNoAxeViolations(admin.page);

  // Negative paths across roles: each app shows an access screen and the API refuses.
  await shopper.page.goto(workspace);
  await expect(
    shopper.page.getByRole('heading', { name: 'Sign in to continue' }),
  ).toBeVisible();
  await merchant.page.goto(ADMIN);
  await expect(
    merchant.page.getByRole('button', { name: 'Sign in' }),
  ).toBeVisible();
  const organizationId = new URL(workspace).pathname.split('/')[2]!;
  const forbidden = await apiSession(browser, MERCHANT, shopperEmail, PASSWORD);
  expect(
    (
      await forbidden.call(
        'GET',
        `/api/v1/organizations/${organizationId}/store`,
      )
    ).status,
  ).toBe(403);
  expect((await forbidden.call('GET', '/api/v1/admin/checkouts')).status).toBe(
    403,
  );
  await forbidden.close();

  expect([...merchant.errors, ...admin.errors, ...shopper.errors]).toEqual([]);
  // The only client errors are the API's answers for "not created yet".
  const expected = [
    /^404 GET \/api\/v1\/merchant-applications\/me$/,
    /^404 GET \/api\/v1\/checkouts\/[0-9a-f-]+\/payment$/,
  ];
  expect(
    [
      ...merchant.clientErrors,
      ...admin.clientErrors,
      ...shopper.clientErrors,
    ].filter((entry) => !expected.some((pattern) => pattern.test(entry))),
  ).toEqual([]);

  await Promise.all([
    merchant.context.close(),
    admin.context.close(),
    shopper.context.close(),
  ]);
});

test('sessions stay on their own host, and switching accounts leaves no data behind', async ({
  browser,
}) => {
  const { context, page } = await actor(browser);
  // Signed in on the merchant host only.
  await page.goto(MERCHANT);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await signIn(page, 'north@orderflow.test', SEEDED_PASSWORD);
  await page.goto(MERCHANT);
  await page.waitForURL(/\/o\/[^/]+$/);
  await expect(
    page.getByRole('heading', { level: 1, name: 'Northwind Goods' }),
  ).toBeVisible();
  const cookies = await context.cookies();
  const session = cookies.filter((cookie) => cookie.name.startsWith('__Host-'));
  expect(session.map((cookie) => cookie.domain)).toEqual([
    'merchant.orderflow.localhost',
  ]);
  expect(session.every((cookie) => cookie.httpOnly && cookie.secure)).toBe(
    true,
  );
  expect(await page.evaluate(() => document.cookie)).not.toContain('__Host-');
  for (const origin of [SHOP, ADMIN]) {
    await page.goto(origin);
    await expect(
      page.getByRole('button', { name: 'Sign in' }).first(),
    ).toBeVisible();
  }

  // Signing out and in as another merchant in the same tab shows only that tenant.
  await page.goto(MERCHANT);
  await page.waitForURL(/\/o\/[^/]+$/);
  await page
    .getByRole('navigation', { name: 'Merchant navigation' })
    .getByRole('link', { name: 'Products' })
    .click();
  await expect(
    page.getByRole('link', { name: 'Dot Grid Notebook' }),
  ).toBeVisible();
  await page.getByRole('button', { name: /^Account menu for / }).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await expect(
    page.getByRole('heading', { name: 'Sell on OrderFlow' }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Sign in' }).click();
  await signIn(page, 'harbor@orderflow.test', SEEDED_PASSWORD);
  await page.goto(MERCHANT);
  await page.waitForURL(/\/o\/[^/]+$/);
  await expect(
    page.getByRole('heading', { level: 1, name: 'Harbor Coffee Co' }),
  ).toBeVisible();
  await page
    .getByRole('navigation', { name: 'Merchant navigation' })
    .getByRole('link', { name: 'Products' })
    .click();
  await expect(
    page.getByRole('link', { name: 'Ethiopia Single Origin Beans' }),
  ).toBeVisible();
  await expect(
    page.getByRole('link', { name: 'Dot Grid Notebook' }),
  ).toHaveCount(0);
  await context.close();
});

test('the storefront can be used with the keyboard alone', async ({ page }) => {
  await page.goto(`${SHOP}/products?q=mug`);
  await expect(
    page.getByRole('link', { name: 'Harbor Ceramic Mug' }),
  ).toBeVisible();
  // Reach the product link by tabbing, open it with Enter.
  for (let i = 0; i < 40; i++) {
    await page.keyboard.press('Tab');
    if (
      await page
        .getByRole('link', { name: 'Harbor Ceramic Mug' })
        .evaluate((el) => el === document.activeElement)
    )
      break;
  }
  await expect(
    page.getByRole('link', { name: 'Harbor Ceramic Mug' }),
  ).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(
    page.getByRole('heading', { level: 1, name: 'Harbor Ceramic Mug' }),
  ).toBeVisible();

  // Opening the sign-in modal moves focus into it; Escape closes it and returns focus.
  const signInButton = page.getByRole('button', { name: 'Sign in' }).first();
  await signInButton.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Sign in' });
  await expect(dialog).toBeVisible();
  expect(
    await dialog.evaluate((el) => el.contains(document.activeElement)),
  ).toBe(true);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(signInButton).toBeFocused();
});

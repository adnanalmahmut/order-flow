import { expect, test, type Page } from '@playwright/test';

import {
  expectNoAxeViolations,
  SEEDED_PASSWORD,
  signIn,
  signUpAndVerify,
} from './support/auth';
import { paceAuth } from './support/auth-pacing';
import { captureSimulatedPayment } from './support/payments';
import { SHOP, uniqueEmail } from './support/stack';

// Requires `pnpm dev:seed` (two active stores with stock) and the payment
// simulator (`--profile payments`, PAYMENTS_PROVIDER=simulated).

async function emptyCart(page: Page) {
  await page.evaluate(() =>
    fetch('/api/v1/cart/items', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }),
  );
}

async function addToCart(
  page: Page,
  search: string,
  product: string,
  quantity = 1,
) {
  await page.goto(`${SHOP}/products?q=${encodeURIComponent(search)}`);
  await page.getByRole('link', { name: product }).click();
  await expect(
    page.getByRole('heading', { level: 1, name: product }),
  ).toBeVisible();
  for (let i = 1; i < quantity; i++)
    await page.getByRole('button', { name: 'Increase quantity' }).click();
  await page.getByRole('button', { name: 'Add to cart' }).click();
  await expect(page.getByText(`${product} added to your cart`)).toBeVisible();
}

test('visitors browse, search and filter the public catalog', async ({
  page,
}) => {
  await page.goto(SHOP);
  await expect(
    page.getByRole('heading', {
      level: 1,
      name: 'Shop small stores in one place',
    }),
  ).toBeVisible();
  // The home page shows a selection of active products (any of them: other
  // suites add products, and the API's order is arbitrary).
  await expect(
    page.locator('main a[href^="/products/"]').first(),
  ).toBeVisible();
  await expectNoAxeViolations(page);

  await page
    .getByRole('navigation', { name: 'Main' })
    .getByRole('link', { name: 'Products' })
    .click();
  await page.getByRole('searchbox', { name: 'Search products' }).fill('beans');
  await expect(page).toHaveURL(/q=beans/);
  await expect(
    page.getByRole('link', { name: 'Ethiopia Single Origin Beans' }),
  ).toBeVisible();
  await expect(
    page.getByRole('link', { name: 'Harbor Ceramic Mug' }),
  ).toHaveCount(0);

  await page.getByRole('searchbox', { name: 'Search products' }).fill('');
  await page
    .getByRole('navigation', { name: 'Categories' })
    .getByRole('link', { name: 'Stationery' })
    .click();
  await expect(
    page.getByRole('heading', { level: 1, name: 'Stationery' }),
  ).toBeVisible();
  await expect(
    page.getByRole('link', { name: 'Dot Grid Notebook' }),
  ).toBeVisible();
  await expect(
    page.getByRole('link', { name: 'Pour-Over Brewer' }),
  ).toHaveCount(0);

  await page.getByRole('link', { name: 'Dot Grid Notebook' }).click();
  await expect(
    page.getByRole('link', { name: 'Northwind Goods' }),
  ).toBeVisible();
  await expect(page.getByText('$18.00')).toBeVisible();
  await expectNoAxeViolations(page);

  await page.getByRole('link', { name: 'Northwind Goods' }).click();
  await expect(
    page.getByRole('heading', { level: 1, name: 'Northwind Goods' }),
  ).toBeVisible();
  await expect(
    page.getByRole('link', { name: 'Pour-Over Brewer' }),
  ).toHaveCount(0);
});

test('adding to the cart asks visitors to sign in and returns them to the product', async ({
  page,
}) => {
  await page.goto(`${SHOP}/products?q=notebook`);
  await page.getByRole('link', { name: 'Dot Grid Notebook' }).click();
  await page.waitForURL(/\/products\/[0-9a-f-]{36}\//);
  const productUrl = page.url();
  await page.getByRole('button', { name: 'Add to cart' }).click();
  const dialog = page.getByRole('dialog', { name: 'Sign in' });
  await expect(dialog).toContainText('Sign in to add items to your cart.');
  await signIn(page, 'customer@orderflow.test', SEEDED_PASSWORD);
  // Back on the product; nothing was added automatically.
  await expect(page).toHaveURL(productUrl);
  await emptyCart(page);
  await page.reload();
  await expect(
    page.getByRole('link', { name: 'Cart', exact: true }),
  ).toBeVisible();
});

test('a multi-store cart checks out once and confirms after the sandbox payment', async ({
  page,
}) => {
  await page.goto(SHOP);
  await page.getByRole('button', { name: 'Sign in' }).first().click();
  await signIn(page, 'customer@orderflow.test', SEEDED_PASSWORD);
  await emptyCart(page);

  await addToCart(page, 'mug', 'Harbor Ceramic Mug', 2);
  await addToCart(page, 'beans', 'Ethiopia Single Origin Beans');
  await expect(page.getByRole('link', { name: 'Cart, 3 items' })).toBeVisible();

  await page.getByRole('link', { name: 'Cart, 3 items' }).click();
  await expect(
    page.getByRole('heading', { level: 2, name: 'Northwind Goods' }),
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { level: 2, name: 'Harbor Coffee Co' }),
  ).toBeVisible();
  // 2 × $24.00 + $16.50
  await expect(page.getByText('$64.50')).toBeVisible();
  await expectNoAxeViolations(page);

  await page.getByRole('link', { name: 'Continue to checkout' }).click();
  await expect(
    page.getByRole('heading', { level: 1, name: 'Checkout' }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Place order' }).click();
  await expect(page).toHaveURL(/\/account\/orders\/[0-9a-f-]+\?placed=1/);
  await expect(
    page.getByText('Order placed. Your items are reserved while you pay.'),
  ).toBeVisible();
  await expect(page.getByText('Awaiting payment').first()).toBeVisible();
  const checkoutId = new URL(page.url()).pathname.split('/').at(-1)!;

  await page.getByRole('button', { name: /^Pay / }).click();
  await expect(
    page.getByText('Payment started. Waiting for the payment provider'),
  ).toBeVisible();
  await captureSimulatedPayment(checkoutId);
  // Confirmation arrives asynchronously from the API (no client-side decision).
  await expect(page.getByText('Confirmed', { exact: true })).toBeVisible({
    timeout: 60_000,
  });
  await expect(
    page.getByRole('link', { name: 'Cart', exact: true }),
  ).toBeVisible();

  await page.goto(`${SHOP}/account/orders`);
  await expect(
    page.getByRole('link', { name: checkoutId.slice(0, 8).toUpperCase() }),
  ).toBeVisible();
});

test('a lost order response is retried with the same idempotency key and creates one order', async ({
  page,
}) => {
  await page.goto(SHOP);
  await page.getByRole('button', { name: 'Sign in' }).first().click();
  await signIn(page, 'customer@orderflow.test', SEEDED_PASSWORD);
  await emptyCart(page);
  await addToCart(page, 'pen', 'Fineliner Pen Set');

  const before = await page.evaluate(() =>
    fetch('/api/v1/checkouts?limit=100')
      .then((r) => r.json())
      .then((d: { items: unknown[] }) => d.items.length),
  );
  const keys: string[] = [];
  let dropped = false;
  await page.route('**/api/v1/checkouts', async (route) => {
    keys.push(route.request().headers()['idempotency-key'] ?? '');
    const response = await route.fetch();
    if (!dropped) {
      // The API created the order, but the browser never sees the answer.
      dropped = true;
      await route.abort('connectionreset');
      return;
    }
    await route.fulfill({ response });
  });

  await page.goto(`${SHOP}/checkout`);
  await page.getByRole('button', { name: 'Place order' }).click();
  await expect(
    page.getByRole('alert').filter({ hasText: 'Could not reach the server' }),
  ).toBeVisible();
  await page
    .getByRole('button', { name: 'Try placing the order again' })
    .click();
  await expect(page).toHaveURL(/\/account\/orders\/[0-9a-f-]+/);

  expect(keys).toHaveLength(2);
  expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
  expect(keys[1]).toBe(keys[0]);
  const after = await page.evaluate(() =>
    fetch('/api/v1/checkouts?limit=100')
      .then((r) => r.json())
      .then((d: { items: unknown[] }) => d.items.length),
  );
  expect(after).toBe(before + 1);

  await page.getByRole('button', { name: 'Cancel order' }).click();
  await page
    .getByRole('alertdialog', { name: 'Cancel this order?' })
    .getByRole('button', { name: 'Cancel order' })
    .click();
  await expect(page.getByText('Cancelled', { exact: true })).toBeVisible();
});

test('payment unavailability is explained instead of faked', async ({
  page,
}) => {
  await page.goto(SHOP);
  await page.getByRole('button', { name: 'Sign in' }).first().click();
  await signIn(page, 'customer@orderflow.test', SEEDED_PASSWORD);
  await emptyCart(page);
  await addToCart(page, 'notebook', 'Dot Grid Notebook');
  await page.goto(`${SHOP}/checkout`);
  await page.getByRole('button', { name: 'Place order' }).click();
  await expect(page).toHaveURL(/\/account\/orders\//);

  // The provider configuration is the API's; emulate the disabled answer.
  await page.route('**/api/v1/checkouts/*/payment', (route) =>
    route.request().method() === 'POST'
      ? route.fulfill({
          status: 503,
          contentType: 'application/problem+json',
          body: JSON.stringify({
            type: 'about:blank',
            title: 'Service Unavailable',
            status: 503,
            detail: 'x',
            code: 'PAYMENT_PROVIDER_UNAVAILABLE',
            requestId: 'r',
          }),
        })
      : route.continue(),
  );
  await page.getByRole('button', { name: /^Pay / }).click();
  await expect(
    page.getByText('Online payment is not available in this environment.'),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Cancel order' }).click();
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Cancel order' })
    .click();
  await expect(page.getByText('Cancelled', { exact: true })).toBeVisible();
});

test("customers cannot open another customer's order, and an ended session asks to sign in again", async ({
  browser,
}) => {
  const owner = await browser.newPage();
  await owner.goto(SHOP);
  await owner.getByRole('button', { name: 'Sign in' }).first().click();
  await signIn(owner, 'customer@orderflow.test', SEEDED_PASSWORD);
  const anyOrder = await owner.evaluate(() =>
    fetch('/api/v1/checkouts?limit=1')
      .then((r) => r.json())
      .then((d: { items: Array<{ id: string }> }) => d.items[0]?.id),
  );
  expect(anyOrder).toBeTruthy();

  const other = await browser.newPage();
  const email = uniqueEmail('other-customer');
  await signUpAndVerify(other, SHOP, 'Olive Other', email);
  await signIn(other, email);
  await other.goto(`${SHOP}/account/orders/${anyOrder}`);
  await expect(other.getByText('Order not found')).toBeVisible();
  await other.goto(`${SHOP}/account`);
  await expect(other.getByRole('heading', { name: 'Profile' })).toBeVisible();

  // The other account changes its password elsewhere, ending this session.
  const elsewhere = await browser.newContext({ ignoreHTTPSErrors: true });
  const second = await elsewhere.newPage();
  await second.goto(SHOP);
  await second.getByRole('button', { name: 'Sign in' }).first().click();
  await signIn(second, email);
  await second.goto(`${SHOP}/account`);
  await second.getByLabel('Current password').fill('Correct-Horse-9-Battery');
  await second.getByLabel('New password').fill('Fresh-Horse-8-Battery');
  await paceAuth('change-password');
  await second.getByRole('button', { name: 'Change password' }).click();
  await expect(
    second.getByText('Password changed. Other devices were signed out.'),
  ).toBeVisible();

  // The already-open page learns about it on its next request.
  await other.getByRole('button', { name: 'Save' }).click();
  await expect(other.getByRole('dialog', { name: 'Sign in' })).toContainText(
    'Your session ended. Sign in again to continue.',
  );
  await elsewhere.close();
});

test('the storefront has no horizontal overflow on a phone', async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 780 });
  for (const path of ['/', '/products', '/stores']) {
    await page.goto(`${SHOP}${path}`);
    const overflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    );
    expect(overflow, path).toBeLessThanOrEqual(0);
  }
});

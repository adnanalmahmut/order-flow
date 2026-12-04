import { expect, test, type Browser, type Page } from '@playwright/test';

import { apiSession } from './support/api-session';
import {
  expectNoAxeViolations,
  PASSWORD,
  SEEDED_PASSWORD,
  signIn,
  signUpAndVerify,
} from './support/auth';
import { ADMIN, MERCHANT, SHOP, uniqueEmail } from './support/stack';

// Requires `pnpm dev:seed`: north@ owns Northwind Goods, harbor@ owns Harbor Coffee Co.

async function signInMerchant(
  page: Page,
  email: string,
  password = SEEDED_PASSWORD,
) {
  await page.goto(MERCHANT);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await signIn(page, email, password);
  await page.goto(MERCHANT);
  await page.waitForURL(/\/o\/[^/]+$/);
}

async function organizationOf(
  browser: Browser,
  email: string,
): Promise<string> {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  await signInMerchant(page, email);
  const id = new URL(page.url()).pathname.split('/')[2]!;
  await context.close();
  return id;
}

test('an owner takes a product from draft through stock, publishing, editing and archiving', async ({
  page,
}) => {
  await signInMerchant(page, 'north@orderflow.test');
  await expect(
    page.getByRole('heading', { level: 1, name: 'Northwind Goods' }),
  ).toBeVisible();
  await expect(page.getByText('Owner')).toBeVisible();
  await expectNoAxeViolations(page);

  const sku = `E2E-${Date.now().toString(36).toUpperCase()}`;
  await page
    .getByRole('navigation', { name: 'Merchant navigation' })
    .getByRole('link', { name: 'Products' })
    .click();
  await page.getByRole('link', { name: 'New product' }).click();
  await page.getByLabel('Name').fill('Linen Tea Towel');
  await page.getByLabel('SKU').fill('bad sku!');
  await page.getByLabel('Price (USD)').fill('12.345');
  await page.getByRole('button', { name: 'Create draft' }).click();
  await expect(page.getByText('Use 1-64 letters, digits')).toBeVisible();
  await expect(page.getByText('Enter a price such as 12.50.')).toBeVisible();

  await page.getByLabel('SKU').fill(sku.toLowerCase());
  await page.getByLabel('Price (USD)').fill('14.50');
  await page.getByRole('combobox', { name: 'Category' }).click();
  await page.getByRole('option', { name: 'Home & Kitchen' }).click();
  await page
    .getByLabel('Description')
    .fill('Stonewashed linen towel that dries quickly.');
  await page.getByRole('button', { name: 'Add image' }).click();
  await page
    .getByLabel('Image 1 link')
    .fill('https://shop.orderflow.localhost:8443/demo/tote.svg');
  await page.getByRole('button', { name: 'Create draft' }).click();
  await expect(page.getByText('Product created as a draft')).toBeVisible();
  await expect(
    page.getByRole('heading', { level: 1, name: 'Linen Tea Towel' }),
  ).toBeVisible();
  await expect(page.getByText('Draft', { exact: true }).first()).toBeVisible();
  await expect(page.getByLabel('SKU')).toHaveValue(sku);
  await expectNoAxeViolations(page);

  await page.getByRole('button', { name: 'Publish product' }).click();
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Publish' })
    .click();
  await expect(page.getByText('Product published')).toBeVisible();

  const productId = new URL(page.url()).pathname.split('/').at(-1)!;
  await page.goto(
    page.url().replace(/\/products\/.*/, `/inventory/${productId}`),
  );
  await expect(
    page.getByRole('heading', { level: 1, name: 'Linen Tea Towel' }),
  ).toBeVisible();
  await page.getByLabel('Quantity').fill('12');
  await page.getByLabel('Reason (optional)').fill('First delivery');
  await page.getByRole('button', { name: 'Apply adjustment' }).click();
  await expect(page.getByText('Stock updated')).toBeVisible();
  await expect(page.getByRole('cell', { name: '+12' })).toBeVisible();

  await page.getByRole('radio', { name: 'Remove stock' }).click();
  await page.getByLabel('Quantity').fill('50');
  await page.getByRole('button', { name: 'Apply adjustment' }).click();
  await expect(
    page.getByRole('alert').filter({
      hasText: 'Stock cannot go below the units reserved for open orders',
    }),
  ).toBeVisible();
  // The rejected decrease left stock and history unchanged.
  await expect(page.getByRole('cell', { name: '-50' })).toHaveCount(0);

  // Edit the live product, then archive it; shoppers follow each change.
  const publicPrice = () =>
    page.evaluate(
      (id) =>
        fetch(`/api/v1/products/${id}`).then((r) =>
          r.ok
            ? r.json().then((p: { priceMinor: number }) => p.priceMinor)
            : r.status,
        ),
      productId,
    );
  await page.goto(
    page.url().replace(/\/inventory\/.*/, `/products/${productId}`),
  );
  await page.getByLabel('Price (USD)').fill('16.00');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByText('Product saved')).toBeVisible();
  expect(await publicPrice()).toBe(1600);
  await page.getByRole('button', { name: 'Archive product' }).click();
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Archive' })
    .click();
  await expect(page.getByText('Product archived')).toBeVisible();
  await expect(page.getByText('Archived products are hidden')).toBeVisible();
  expect(await publicPrice()).toBe(404);
});

test('merchant orders show the store part of customer orders', async ({
  page,
}) => {
  await signInMerchant(page, 'north@orderflow.test');
  await page
    .getByRole('navigation', { name: 'Merchant navigation' })
    .getByRole('link', { name: 'Orders' })
    .click();
  await page
    .getByRole('group', { name: 'Filter orders by status' })
    .getByRole('button', { name: 'Confirmed' })
    .click();
  const first = page
    .getByRole('table', { name: 'Orders' })
    .getByRole('link')
    .first();
  await expect(first).toBeVisible();
  await first.click();
  await expect(page.getByRole('heading', { name: 'Items' })).toBeVisible();
  await expect(
    page.getByText('Confirmed', { exact: true }).first(),
  ).toBeVisible();
  await expectNoAxeViolations(page);
});

test("a merchant cannot open another organization's workspace", async ({
  browser,
  page,
}) => {
  const harbor = await organizationOf(browser, 'harbor@orderflow.test');
  await signInMerchant(page, 'north@orderflow.test');
  await page.goto(`${MERCHANT}/o/${harbor}`);
  await expect(
    page.getByRole('heading', { name: 'No access to this store' }),
  ).toBeVisible();
  // The API refuses it as well; the screen is not the only guard.
  const status = await page.evaluate(
    (id) => fetch(`/api/v1/organizations/${id}/store`).then((r) => r.status),
    harbor,
  );
  expect(status).toBe(403);
});

test('a new account applies to sell and sees the pending review', async ({
  page,
}) => {
  const email = uniqueEmail('applicant');
  await signUpAndVerify(page, MERCHANT, 'Ari Applicant', email);
  await signIn(page, email);
  await page.goto(MERCHANT);
  await expect(page).toHaveURL(`${MERCHANT}/apply`);
  await page.getByLabel('Store name').fill('Ari Ceramics');
  await page
    .getByLabel('What do you sell?')
    .fill('Handmade stoneware bowls and cups.');
  await page.getByLabel('Contact phone').fill('0049 30 1234');
  await page.getByRole('combobox', { name: 'Country' }).click();
  await page.getByRole('option', { name: 'Germany' }).click();
  await page.getByRole('button', { name: 'Submit application' }).click();
  await expect(page.getByText('Use international format')).toBeVisible();
  await page.getByLabel('Contact phone').fill('+49301234567');
  await page.getByRole('button', { name: 'Submit application' }).click();
  await expect(page.getByText('Under review')).toBeVisible();
  await expectNoAxeViolations(page);
});

async function submitApplication(page: Page, storeName: string) {
  await page.getByLabel('Store name').fill(storeName);
  await page
    .getByLabel('What do you sell?')
    .fill('Wheel-thrown stoneware made in small batches.');
  await page.getByLabel('Contact phone').fill('+49301234567');
  await page.getByRole('combobox', { name: 'Country' }).click();
  await page.getByRole('option', { name: 'Germany' }).click();
  await page.getByRole('button', { name: 'Submit application' }).click();
  await expect(page.getByText('Under review')).toBeVisible();
}

test('a rejected applicant reapplies, is approved and publishes the new store', async ({
  browser,
  page,
}) => {
  const email = uniqueEmail('founder');
  const storeName = `Fern Pottery ${Date.now().toString(36)}`;
  await signUpAndVerify(page, MERCHANT, 'Fern Founder', email);
  await signIn(page, email);
  await page.goto(MERCHANT);
  await expect(page).toHaveURL(`${MERCHANT}/apply`);
  await submitApplication(page, storeName);

  const myApplicationId = () =>
    page.evaluate(() =>
      fetch('/api/v1/merchant-applications/me')
        .then((r) => r.json() as Promise<{ id: string }>)
        .then((a) => a.id),
    );
  const admin = await apiSession(browser, ADMIN, 'admin@orderflow.test');
  try {
    await admin.ok(
      'POST',
      `/api/v1/admin/merchant-applications/${await myApplicationId()}/reject`,
      { rejectionReason: 'Please add a phone number we can reach.' },
    );
    await page.reload();
    await expect(page.getByText('Not approved')).toBeVisible();
    await expect(
      page.getByText('Please add a phone number we can reach.'),
    ).toBeVisible();
    await page
      .getByRole('button', { name: 'Submit a new application' })
      .click();
    await submitApplication(page, storeName);
    await expect(
      page.getByRole('heading', { name: 'Earlier applications' }),
    ).toBeVisible();
    await admin.ok(
      'POST',
      `/api/v1/admin/merchant-applications/${await myApplicationId()}/approve`,
      {},
    );
  } finally {
    await admin.close();
  }

  await page.reload();
  await expect(page.getByText('Approved', { exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Open your store' }).click();
  await page.waitForURL(/\/o\/[^/]+$/);
  await expect(
    page.getByRole('heading', { level: 1, name: storeName }),
  ).toBeVisible();
  await expect(page.getByText('Owner')).toBeVisible();

  await page
    .getByRole('navigation', { name: 'Merchant navigation' })
    .getByRole('link', { name: 'Store' })
    .click();
  await expect(page.getByText('Draft', { exact: true })).toBeVisible();
  await page
    .getByLabel('Description')
    .fill('Wheel-thrown stoneware bowls and cups, glazed by hand.');
  await page.getByRole('button', { name: 'Save profile' }).click();
  await expect(page.getByText('Store profile saved')).toBeVisible();
  await page.getByRole('button', { name: 'Publish store' }).click();
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Publish store' })
    .click();
  await expect(page.getByText('Your store is live')).toBeVisible();
  await expect(page.getByText('Active', { exact: true })).toBeVisible();
  await expectNoAxeViolations(page);

  // Shoppers can now open the store page.
  const organizationId = new URL(page.url()).pathname.split('/')[2]!;
  const store = await page.evaluate(
    (id) =>
      fetch(`/api/v1/organizations/${id}/store`).then(
        (r) => r.json() as Promise<{ id: string; slug: string }>,
      ),
    organizationId,
  );
  const shopper = await browser.newPage({ ignoreHTTPSErrors: true });
  await shopper.goto(`${SHOP}/stores/${store.slug}`);
  await expect(
    shopper.getByRole('heading', { level: 1, name: storeName }),
  ).toBeVisible();
  await shopper.close();

  // Keep repeated runs from filling the public store list.
  const cleanup = await apiSession(browser, ADMIN, 'admin@orderflow.test');
  await cleanup.ok('POST', `/api/v1/admin/stores/${store.id}/suspend`, {});
  await cleanup.close();
});

test('admins and members see only what their role allows, and the API agrees', async ({
  browser,
  page,
}) => {
  const people = {
    admin: uniqueEmail('store-admin'),
    member: uniqueEmail('store-member'),
  };
  await signUpAndVerify(page, MERCHANT, 'Sam Staff', people.admin);
  await signUpAndVerify(page, MERCHANT, 'Mo Member', people.member);

  // Invitation emails are not delivered (capability gap), so the invitees
  // accept through the API, as an invitation link would.
  const owner = await apiSession(browser, MERCHANT, 'north@orderflow.test');
  const organizationId = (
    await owner.ok<Array<{ id: string }>>('GET', '/api/auth/organization/list')
  )[0]!.id;
  const base = `/api/v1/organizations/${organizationId}`;
  try {
    for (const role of ['admin', 'member'] as const) {
      await owner.ok('POST', '/api/auth/organization/invite-member', {
        email: people[role],
        role,
        organizationId,
      });
      const invitee = await apiSession(
        browser,
        MERCHANT,
        people[role],
        PASSWORD,
      );
      const [invitation] = await invitee.ok<Array<{ id: string }>>(
        'GET',
        '/api/auth/organization/list-user-invitations',
      );
      await invitee.ok('POST', '/api/auth/organization/accept-invitation', {
        invitationId: invitation!.id,
      });
      await invitee.close();
    }

    await signInMerchant(page, people.member, PASSWORD);
    await expect(page.getByText('Member', { exact: true })).toBeVisible();
    const nav = page.getByRole('navigation', { name: 'Merchant navigation' });
    await nav.getByRole('link', { name: 'Products' }).click();
    await expect(page.getByRole('table', { name: 'Products' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'New product' })).toHaveCount(
      0,
    );
    await nav.getByRole('link', { name: 'Store' }).click();
    await expect(page.getByLabel('Store name')).toBeDisabled();
    await expect(
      page.getByRole('button', { name: 'Save profile' }),
    ).toHaveCount(0);
    await nav.getByRole('link', { name: 'Inventory' }).click();
    await page
      .getByRole('table', { name: 'Stock levels' })
      .getByRole('link')
      .first()
      .click();
    await expect(
      page.getByText('Your role can view stock but not change it.'),
    ).toBeVisible();
    await expectNoAxeViolations(page);

    // Hidden controls are a convenience; the API refuses the same actions.
    const productId = new URL(page.url()).pathname.split('/').at(-1)!;
    const statuses = await page.evaluate(
      async ([b, p]) => {
        const send = (method: string, path: string, body: unknown) =>
          fetch(path, {
            method,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }).then((r) => r.status);
        return [
          await send('POST', `${b}/products`, {
            name: 'Nope',
            sku: 'NOPE-1',
            priceMinor: 100,
            currency: 'USD',
          }),
          await send('PATCH', `${b}/store`, {
            description: 'Changed by a member',
          }),
          await send('POST', `${b}/inventory/${p}/adjustments`, {
            operationId: crypto.randomUUID(),
            type: 'increase',
            quantity: 1,
          }),
          await send('POST', `${b}/store/publish`, {}),
        ];
      },
      [base, productId] as const,
    );
    expect(statuses).toEqual([403, 403, 403, 403]);

    // An admin edits the profile but cannot publish; only the owner can.
    const admin = await apiSession(browser, MERCHANT, people.admin, PASSWORD);
    expect((await admin.call('POST', `${base}/store/publish`, {})).status).toBe(
      403,
    );
    expect((await admin.call('GET', `${base}/store`)).status).toBe(200);
    await admin.close();
  } finally {
    for (const email of Object.values(people))
      await owner.call('POST', '/api/auth/organization/remove-member', {
        memberIdOrEmail: email,
        organizationId,
      });
    await owner.close();
  }
});

test('a stock adjustment retried after a lost response is applied once', async ({
  page,
}) => {
  await signInMerchant(page, 'north@orderflow.test');
  await page
    .getByRole('navigation', { name: 'Merchant navigation' })
    .getByRole('link', { name: 'Inventory' })
    .click();
  await page
    .getByRole('table', { name: 'Stock levels' })
    .getByRole('link')
    .first()
    .click();
  const onHand = page
    .locator('dt', { hasText: 'On hand' })
    .locator('xpath=following-sibling::dd');
  const before = Number(await onHand.textContent());

  const operationIds: string[] = [];
  await page.route(
    '**/api/v1/organizations/*/inventory/*/adjustments',
    async (route) => {
      operationIds.push(
        (route.request().postDataJSON() as { operationId: string }).operationId,
      );
      const response = await route.fetch();
      // The API applied the first attempt; the browser never sees the answer.
      if (operationIds.length === 1) return route.abort('connectionreset');
      return route.fulfill({ response });
    },
  );

  const reason = `Recount ${Date.now().toString(36)}`;
  await page.getByLabel('Quantity').fill('3');
  await page.getByLabel('Reason (optional)').fill(reason);
  await page.getByRole('button', { name: 'Apply adjustment' }).click();
  await expect(
    page.getByRole('alert').filter({ hasText: 'Could not reach the server' }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Apply adjustment' }).click();
  await expect(page.getByText('Stock updated')).toBeVisible();

  expect(operationIds).toHaveLength(2);
  expect(operationIds[1]).toBe(operationIds[0]);
  await expect(onHand).toHaveText(String(before + 3));
  await expect(page.getByRole('cell', { name: reason })).toHaveCount(1);
});

test('workspace pages render without console errors in either theme', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on(
    'console',
    (message) =>
      message.type() === 'error' &&
      // signIn() waits out Better Auth's rate limit when earlier suites used it.
      !/^Failed to load resource: .* 429/.test(message.text()) &&
      errors.push(`${new URL(page.url()).pathname}: ${message.text()}`),
  );
  await signInMerchant(page, 'north@orderflow.test');
  const base = page.url();
  for (const path of [
    '',
    '/store',
    '/products',
    '/products/new',
    '/inventory',
    '/orders',
    '/team',
  ]) {
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme });
      await page.goto(base + path);
      await page.waitForLoadState('networkidle');
    }
  }
  expect(errors).toEqual([]);
});

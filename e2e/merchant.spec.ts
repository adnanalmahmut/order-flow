import { expect, test, type Browser, type Page } from '@playwright/test';

import { expectNoAxeViolations, SEEDED_PASSWORD, signIn, signUpAndVerify } from './support/auth';
import { MERCHANT, uniqueEmail } from './support/stack';

// Requires `pnpm dev:seed`: north@ owns Northwind Goods, harbor@ owns Harbor Coffee Co.

async function signInMerchant(page: Page, email: string) {
  await page.goto(MERCHANT);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await signIn(page, email, SEEDED_PASSWORD);
  await page.goto(MERCHANT);
  await page.waitForURL(/\/o\/[^/]+$/);
}

async function organizationOf(browser: Browser, email: string): Promise<string> {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  await signInMerchant(page, email);
  const id = new URL(page.url()).pathname.split('/')[2]!;
  await context.close();
  return id;
}

test('an owner manages a product from draft to stocked and published', async ({ page }) => {
  await signInMerchant(page, 'north@orderflow.test');
  await expect(page.getByRole('heading', { level: 1, name: 'Northwind Goods' })).toBeVisible();
  await expect(page.getByText('Owner')).toBeVisible();
  await expectNoAxeViolations(page);

  const sku = `E2E-${Date.now().toString(36).toUpperCase()}`;
  await page.getByRole('navigation', { name: 'Merchant navigation' }).getByRole('link', { name: 'Products' }).click();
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
  await page.getByLabel('Description').fill('Stonewashed linen towel that dries quickly.');
  await page.getByRole('button', { name: 'Add image' }).click();
  await page.getByLabel('Image 1 link').fill('https://shop.orderflow.localhost:8443/demo/tote.svg');
  await page.getByRole('button', { name: 'Create draft' }).click();
  await expect(page.getByText('Product created as a draft')).toBeVisible();
  await expect(page.getByRole('heading', { level: 1, name: 'Linen Tea Towel' })).toBeVisible();
  await expect(page.getByText('Draft', { exact: true }).first()).toBeVisible();
  await expect(page.getByLabel('SKU')).toHaveValue(sku);
  await expectNoAxeViolations(page);

  await page.getByRole('button', { name: 'Publish product' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Publish' }).click();
  await expect(page.getByText('Product published')).toBeVisible();

  const productId = new URL(page.url()).pathname.split('/').at(-1)!;
  await page.goto(page.url().replace(/\/products\/.*/, `/inventory/${productId}`));
  await expect(page.getByRole('heading', { level: 1, name: 'Linen Tea Towel' })).toBeVisible();
  await page.getByLabel('Quantity').fill('12');
  await page.getByLabel('Reason (optional)').fill('First delivery');
  await page.getByRole('button', { name: 'Apply adjustment' }).click();
  await expect(page.getByText('Stock updated')).toBeVisible();
  await expect(page.getByRole('cell', { name: '+12' })).toBeVisible();

  await page.getByRole('radio', { name: 'Remove stock' }).click();
  await page.getByLabel('Quantity').fill('50');
  await page.getByRole('button', { name: 'Apply adjustment' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Stock cannot go below the units reserved for open orders' })).toBeVisible();
  // The rejected decrease left stock and history unchanged.
  await expect(page.getByRole('cell', { name: '-50' })).toHaveCount(0);
});

test('merchant orders show the store part of customer orders', async ({ page }) => {
  await signInMerchant(page, 'north@orderflow.test');
  await page.getByRole('navigation', { name: 'Merchant navigation' }).getByRole('link', { name: 'Orders' }).click();
  await page.getByRole('group', { name: 'Filter orders by status' }).getByRole('button', { name: 'Confirmed' }).click();
  const first = page.getByRole('table', { name: 'Orders' }).getByRole('link').first();
  await expect(first).toBeVisible();
  await first.click();
  await expect(page.getByRole('heading', { name: 'Items' })).toBeVisible();
  await expect(page.getByText('Confirmed', { exact: true }).first()).toBeVisible();
  await expectNoAxeViolations(page);
});

test("a merchant cannot open another organization's workspace", async ({ browser, page }) => {
  const harbor = await organizationOf(browser, 'harbor@orderflow.test');
  await signInMerchant(page, 'north@orderflow.test');
  await page.goto(`${MERCHANT}/o/${harbor}`);
  await expect(page.getByRole('heading', { name: 'No access to this store' })).toBeVisible();
  // The API refuses it as well; the screen is not the only guard.
  const status = await page.evaluate((id) => fetch(`/api/v1/organizations/${id}/store`).then((r) => r.status), harbor);
  expect(status).toBe(403);
});

test('a new account applies to sell and sees the pending review', async ({ page }) => {
  const email = uniqueEmail('applicant');
  await signUpAndVerify(page, MERCHANT, 'Ari Applicant', email);
  await signIn(page, email);
  await page.goto(MERCHANT);
  await expect(page).toHaveURL(`${MERCHANT}/apply`);
  await page.getByLabel('Store name').fill('Ari Ceramics');
  await page.getByLabel('What do you sell?').fill('Handmade stoneware bowls and cups.');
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

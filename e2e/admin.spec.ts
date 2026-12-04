import { expect, test, type Browser, type Page } from '@playwright/test';

import { apiSession, type ApiSession } from './support/api-session';
import {
  expectNoAxeViolations,
  PASSWORD,
  SEEDED_PASSWORD,
  signIn,
  signUpAndVerify,
} from './support/auth';
import { ADMIN, MERCHANT, SHOP, uniqueEmail } from './support/stack';

// Requires `pnpm dev:seed`: admin@ is the super administrator.
const SUPER_ADMIN = 'admin@orderflow.test';

async function signInAdmin(
  page: Page,
  email = SUPER_ADMIN,
  password = SEEDED_PASSWORD,
) {
  await page.goto(ADMIN);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await signIn(page, email, password);
  await expect(
    page.getByRole('navigation', { name: 'Admin navigation' }),
  ).toBeVisible();
}

/** Dev servers compile routes on first visit and hot-reload the page; act once it settles. */
async function settled(page: Page) {
  await page.waitForLoadState('networkidle');
}

function nav(page: Page, name: string) {
  return page
    .getByRole('navigation', { name: 'Admin navigation' })
    .getByRole('link', { name });
}

/** A verified account with a pending merchant application, created through the real API. */
async function applicant(
  browser: Browser,
  page: Page,
  storeName: string,
): Promise<{ email: string; session: ApiSession }> {
  const email = uniqueEmail('applicant');
  await signUpAndVerify(page, MERCHANT, 'Ada Applicant', email);
  const session = await apiSession(browser, MERCHANT, email, PASSWORD);
  await session.ok('POST', '/api/v1/merchant-applications', {
    proposedStoreName: storeName,
    businessDescription: 'Small-batch goods for the e2e suite.',
    contactPhone: '+49301234567',
    countryCode: 'DE',
  });
  return { email, session };
}

test('non-administrators are refused by the admin API', async ({ browser }) => {
  const customer = await apiSession(browser, ADMIN, 'customer@orderflow.test');
  try {
    for (const path of [
      '/api/v1/admin/merchant-applications',
      '/api/v1/admin/stores',
      '/api/v1/admin/payments',
      '/api/auth/admin/list-users',
    ]) {
      expect((await customer.call('GET', path)).status, path).toBe(403);
    }
  } finally {
    await customer.close();
  }
});

test('an administrator approves one application and rejects another', async ({
  browser,
  page,
}) => {
  const suffix = Date.now().toString(36);
  const approved = await applicant(browser, page, `Juniper Goods ${suffix}`);
  const rejected = await applicant(browser, page, `Quartz Supply ${suffix}`);
  try {
    await signInAdmin(page);
    await nav(page, 'Applications').click();
    const table = page.getByRole('table', { name: 'Merchant applications' });
    await table.getByRole('link', { name: `Juniper Goods ${suffix}` }).click();
    await expect(
      page.getByRole('heading', { level: 1, name: `Juniper Goods ${suffix}` }),
    ).toBeVisible();
    await expectNoAxeViolations(page);
    await settled(page);
    await page.getByRole('button', { name: 'Approve' }).click();
    await page
      .getByRole('alertdialog')
      .getByRole('button', { name: 'Approve' })
      .click();
    await expect(page.getByText('Application approved')).toBeVisible();
    await expect(page.getByText('Approved', { exact: true })).toBeVisible();
    await page.getByRole('link', { name: 'View the store' }).click();
    await expect(
      page.getByRole('heading', { level: 1, name: `Juniper Goods ${suffix}` }),
    ).toBeVisible();
    await expect(page.getByText('Draft', { exact: true })).toBeVisible();
    // The applicant now belongs to the provisioned organization.
    const organizations = await approved.session.ok<Array<{ name: string }>>(
      'GET',
      '/api/auth/organization/list',
    );
    expect(organizations.map((o) => o.name)).toEqual([
      `Juniper Goods ${suffix}`,
    ]);

    await nav(page, 'Applications').click();
    await table.getByRole('link', { name: `Quartz Supply ${suffix}` }).click();
    await expect(
      page.getByRole('heading', { level: 1, name: `Quartz Supply ${suffix}` }),
    ).toBeVisible();
    await settled(page);
    await page.getByRole('button', { name: 'Reject' }).click();
    const dialog = page.getByRole('alertdialog');
    await dialog.getByLabel('Reason').fill('No');
    await dialog.getByRole('button', { name: 'Reject application' }).click();
    await expect(dialog.getByText('Use at least 5 characters.')).toBeVisible();
    await dialog
      .getByLabel('Reason')
      .fill('We cannot verify the business yet.');
    await dialog.getByRole('button', { name: 'Reject application' }).click();
    await expect(page.getByText('Application rejected')).toBeVisible();
    await expect(page.getByText('Rejected', { exact: true })).toBeVisible();
    const mine = await rejected.session.ok<{
      status: string;
      rejectionReason: string;
    }>('GET', '/api/v1/merchant-applications/me');
    expect(mine).toMatchObject({
      status: 'rejected',
      rejectionReason: 'We cannot verify the business yet.',
    });
  } finally {
    await approved.session.close();
    await rejected.session.close();
  }
});

test('an administrator suspends and reactivates a store, and shoppers follow', async ({
  browser,
  page,
}) => {
  const shopper = await apiSession(browser, SHOP, 'customer@orderflow.test');
  const admin = await apiSession(browser, ADMIN, SUPER_ADMIN);
  const owner = await apiSession(browser, MERCHANT, 'harbor@orderflow.test');
  const [organization] = await owner.ok<Array<{ id: string }>>(
    'GET',
    '/api/auth/organization/list',
  );
  const store = await owner.ok<{ id: string; slug: string }>(
    'GET',
    `/api/v1/organizations/${organization!.id}/store`,
  );
  await owner.close();
  try {
    await signInAdmin(page);
    await page.goto(`${ADMIN}/stores/${store.id}`);
    await expect(page.getByText('Active', { exact: true })).toBeVisible();
    await settled(page);
    await page.getByRole('button', { name: 'Suspend store' }).click();
    await page
      .getByRole('alertdialog')
      .getByRole('button', { name: 'Suspend store' })
      .click();
    await expect(page.getByText('Store suspended')).toBeVisible();
    await expect(page.getByText('Suspended', { exact: true })).toBeVisible();
    expect(
      (await shopper.call('GET', `/api/v1/stores/${store.slug}`)).status,
    ).toBe(404);

    await page.getByRole('button', { name: 'Reactivate store' }).click();
    await page
      .getByRole('alertdialog')
      .getByRole('button', { name: 'Reactivate store' })
      .click();
    await expect(page.getByText('Store reactivated')).toBeVisible();
    await expect(page.getByText('Active', { exact: true })).toBeVisible();
    expect(
      (await shopper.call('GET', `/api/v1/stores/${store.slug}`)).status,
    ).toBe(200);
  } finally {
    // Leave the seeded store as the other suites expect it.
    const { data } = await admin.call<{ status: string }>(
      'GET',
      `/api/v1/admin/stores/${store.id}`,
    );
    if (data.status === 'suspended')
      await admin.ok('POST', `/api/v1/admin/stores/${store.id}/reactivate`, {});
    await admin.close();
    await shopper.close();
  }
});

test('an administrator creates, renames and archives a category', async ({
  browser,
  page,
}) => {
  const name = `Garden ${Date.now().toString(36)}`;
  await signInAdmin(page);
  await nav(page, 'Categories').click();
  await page.getByRole('button', { name: 'New category' }).click();
  const dialog = page.getByRole('dialog', { name: 'New category' });
  await dialog.getByLabel('Name').fill('G');
  await dialog.getByRole('button', { name: 'Create category' }).click();
  await expect(dialog.getByText('Use at least 2 characters.')).toBeVisible();
  await dialog.getByLabel('Name').fill(name);
  await dialog.getByRole('button', { name: 'Create category' }).click();
  await expect(page.getByText('Category created')).toBeVisible();

  const table = page.getByRole('table', { name: 'Categories' });
  await expect(table.getByRole('cell', { name, exact: true })).toBeVisible();
  await table.getByRole('button', { name: `Rename ${name}` }).click();
  const rename = page.getByRole('dialog', { name: 'Rename category' });
  await rename.getByLabel('Name').fill(`${name} Tools`);
  await rename.getByRole('button', { name: 'Save name' }).click();
  await expect(page.getByText('Category renamed')).toBeVisible();
  await expectNoAxeViolations(page);

  const shopper = await apiSession(browser, SHOP, 'customer@orderflow.test');
  const publicNames = async () =>
    (
      await shopper.ok<{ items: Array<{ name: string }> }>(
        'GET',
        '/api/v1/categories?limit=100',
      )
    ).items.map((c) => c.name);
  expect(await publicNames()).toContain(`${name} Tools`);

  await table.getByRole('button', { name: `Archive ${name} Tools` }).click();
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Archive category' })
    .click();
  await expect(page.getByText('Category archived')).toBeVisible();
  await expect(
    table
      .getByRole('row', { name: new RegExp(`${name} Tools`) })
      .getByText('Archived'),
  ).toBeVisible();
  expect(await publicNames()).not.toContain(`${name} Tools`);
  await shopper.close();
});

test('an administrator reviews orders and requests payment reconciliation', async ({
  page,
}) => {
  await signInAdmin(page);
  await nav(page, 'Orders').click();
  await page
    .getByRole('group', { name: 'Filter orders by status' })
    .getByRole('button', { name: 'Confirmed' })
    .click();
  await page
    .getByRole('table', { name: 'Orders' })
    .getByRole('link')
    .first()
    .click();
  await expect(page.getByRole('heading', { name: 'Timeline' })).toBeVisible();
  await expectNoAxeViolations(page);

  await nav(page, 'Payments').click();
  await page
    .getByRole('group', { name: 'Filter payments' })
    .getByRole('button', { name: 'Captured' })
    .click();
  await page
    .getByRole('table', { name: 'Payments' })
    .getByRole('link')
    .first()
    .click();
  await expect(
    page.getByRole('heading', { name: 'Reconciliation' }),
  ).toBeVisible();
  const accepted = page.waitForResponse(
    (r) => r.url().endsWith('/reconcile') && r.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Request reconciliation' }).click();
  expect((await accepted).status()).toBe(202);
  await expect(page.getByText('Reconciliation requested')).toBeVisible();
  // The worker records the provider's answer on the payment.
  await expect(async () => {
    await page.getByRole('button', { name: 'Refresh' }).click();
    await expect(page.getByText('Verified', { exact: true })).toBeVisible({
      timeout: 1_000,
    });
  }).toPass({ timeout: 30_000 });
  await expectNoAxeViolations(page);
});

test('an administrator bans and unbans a user', async ({ browser, page }) => {
  const email = uniqueEmail('bannable');
  await signUpAndVerify(page, SHOP, 'Bo Bannable', email);
  await signInAdmin(page);
  await nav(page, 'Users').click();
  await page
    .getByRole('searchbox', { name: 'Search users by email' })
    .fill(email);
  await page
    .getByRole('table', { name: 'Users' })
    .getByRole('row')
    .filter({ hasText: email })
    .getByRole('link', { name: 'Bo Bannable' })
    .click();
  await expect(
    page.getByRole('heading', { level: 1, name: 'Bo Bannable' }),
  ).toBeVisible();

  await page.getByRole('button', { name: 'Ban user' }).click();
  await page
    .getByRole('alertdialog')
    .getByLabel('Reason (optional)')
    .fill('Repeated payment abuse');
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Ban user' })
    .click();
  await expect(page.getByText('User banned')).toBeVisible();
  await expect(page.getByText('Banned', { exact: true })).toBeVisible();
  await expect(page.getByText('Repeated payment abuse')).toBeVisible();
  // Audit once the dialog's exit animation has finished.
  await expect(page.getByRole('alertdialog')).toBeHidden();
  await expectNoAxeViolations(page);
  await expect(apiSession(browser, SHOP, email, PASSWORD)).rejects.toThrow(
    /403/,
  );

  await page.getByRole('button', { name: 'Unban user' }).click();
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Unban user' })
    .click();
  await expect(page.getByText('User unbanned')).toBeVisible();
  const session = await apiSession(browser, SHOP, email, PASSWORD);
  await session.close();
});

test('only a super admin changes roles, and an admin cannot act on a super admin', async ({
  browser,
  page,
}) => {
  const email = uniqueEmail('new-admin');
  await signUpAndVerify(page, SHOP, 'Nia Newadmin', email);

  // The super admin promotes the account through the UI.
  await signInAdmin(page);
  await nav(page, 'Users').click();
  await page
    .getByRole('searchbox', { name: 'Search users by email' })
    .fill(email);
  await page
    .getByRole('table', { name: 'Users' })
    .getByRole('row')
    .filter({ hasText: email })
    .getByRole('link', { name: 'Nia Newadmin' })
    .click();
  await page.getByRole('combobox', { name: 'Role' }).click();
  await page.getByRole('option', { name: 'Admin', exact: true }).click();
  await page.getByRole('button', { name: 'Change role' }).click();
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Change role' })
    .click();
  await expect(page.getByText('Role changed')).toBeVisible();
  // The super admin cannot change their own role.
  const superAdmin = await apiSession(browser, ADMIN, SUPER_ADMIN);
  const superAdminId = (
    await superAdmin.ok<{ user: { id: string } }>(
      'GET',
      '/api/auth/get-session',
    )
  ).user.id;
  await page.goto(`${ADMIN}/users/${superAdminId}`);
  await expect(
    page.getByRole('heading', { level: 1, name: 'Ada Admin' }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Change role' })).toHaveCount(
    0,
  );
  await superAdmin.close();

  // The new admin sees the super admin's account read-only, and the API agrees.
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const adminPage = await context.newPage();
  await signInAdmin(adminPage, email, PASSWORD);
  await adminPage.goto(`${ADMIN}/users/${superAdminId}`);
  await expect(
    adminPage.getByText('Only a super admin can manage this account.'),
  ).toBeVisible();
  await expect(adminPage.getByRole('button', { name: 'Ban user' })).toHaveCount(
    0,
  );
  await expect(
    adminPage.getByRole('button', { name: 'Sign out everywhere' }),
  ).toHaveCount(0);
  await expect(
    adminPage.getByRole('heading', { name: 'Platform role' }),
  ).toHaveCount(0);
  // Probes that would do no lasting harm if the API ever accepted them (the
  // API's own suite covers ban-user and the rest of the guarded endpoints).
  const statuses = await adminPage.evaluate(async (userId) => {
    const post = (path: string, body: unknown) =>
      fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }).then((r) => r.status);
    return [
      await post('/api/auth/admin/update-user', {
        userId,
        data: { name: 'Ada Admin' },
      }),
      await post('/api/auth/admin/revoke-user-sessions', { userId }),
      await post('/api/auth/admin/set-role', { userId, role: 'super_admin' }),
    ];
  }, superAdminId);
  expect(statuses).toEqual([403, 403, 403]);
  await context.close();
});

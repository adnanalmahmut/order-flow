#!/usr/bin/env node
// Deterministic local demo data, created through the real API (sign-up,
// emailed verification links, merchant applications, approval, catalog and
// stock). The only direct database statement promotes the first platform
// administrator: the API has no way to create one.
//
//   pnpm dev:seed          (API on http://localhost:4000, dev Compose stack)
//
// Safe to re-run: existing users, stores, categories and products are reused.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
const API = process.env.SEED_API_ORIGIN ?? 'http://localhost:4000';
const SHOP =
  process.env.SEED_SHOP_ORIGIN ?? 'https://shop.orderflow.localhost:8443';
const MAIL = join(ROOT, 'apps/api/var/mail');
const AUTH_PACING_FILE =
  process.env.E2E_AUTH_PACING_FILE ??
  join(tmpdir(), 'orderflow-e2e-auth-pacing.json');
export const PASSWORD = 'OrderFlow-Demo-2026';

if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(API)) {
  throw new Error(`Refusing to seed a non-local API: ${API}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function recordAuthPacing(path, throttled = false) {
  const authPath =
    path === '/api/auth/sign-in/email'
      ? 'sign-in'
      : path === '/api/auth/sign-up/email'
        ? 'sign-up'
        : null;
  if (!authPath) return;
  try {
    let current = {};
    try {
      current = JSON.parse(readFileSync(AUTH_PACING_FILE, 'utf8')) ?? {};
    } catch {
      current = {};
    }
    const now = Date.now();
    const prev = current[authPath] ?? { count: 0, last: 0 };
    const count = throttled
      ? 3
      : now - prev.last >= 10_500
        ? 1
        : Math.min(3, (prev.count || 0) + 1);
    current[authPath] = { count, last: now };
    const tmp = `${AUTH_PACING_FILE}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(current), 'utf8');
    renameSync(tmp, AUTH_PACING_FILE);
  } catch {
    // Best-effort pacing handoff for immediately following browser suites.
  }
}

/** Minimal API client: one cookie jar per user, the API origin as trusted Origin. */
class Client {
  cookie = '';
  async call(method, path, body, headers = {}) {
    for (let attempt = 0; attempt < 6; attempt++) {
      const response = await fetch(new URL(path, API), {
        method,
        redirect: 'manual',
        headers: {
          origin: API,
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(this.cookie ? { cookie: this.cookie } : {}),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const cookies = response.headers
        .getSetCookie()
        .map((c) => c.split(';')[0]);
      if (cookies.length) this.cookie = cookies.join('; ');
      // Respect the API's rate limits instead of failing the seed.
      if (response.status === 429) {
        recordAuthPacing(path, true);
        await sleep(11_000);
        continue;
      }
      recordAuthPacing(path, false);
      const text = await response.text();
      const data = text ? JSON.parse(text) : null;
      return { status: response.status, data };
    }
    throw new Error(`${method} ${path}: still rate limited`);
  }
  async ok(method, path, body, headers) {
    const { status, data } = await this.call(method, path, body, headers);
    if (status >= 400)
      throw new Error(
        `${method} ${path} -> ${status}: ${JSON.stringify(data)}`,
      );
    return data;
  }
}

async function verificationLink(email) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const files = (await readdir(MAIL).catch(() => [])).filter((f) =>
      f.endsWith('.eml'),
    );
    const dated = await Promise.all(
      files.map(async (f) => ({ f, t: (await stat(join(MAIL, f))).mtimeMs })),
    );
    for (const { f } of dated.sort((a, b) => b.t - a.t)) {
      const raw = await readFile(join(MAIL, f), 'utf8');
      if (!raw.includes(email) || !/^Subject: Verify/m.test(raw)) continue;
      const plain = raw
        .replace(/=\r?\n/g, '')
        .replace(/=([0-9A-F]{2})/g, (_, h) =>
          String.fromCharCode(parseInt(h, 16)),
        );
      const link = plain.match(/https?:\/\/\S*verify-email\S*/)?.[0];
      if (link) return link;
    }
    await sleep(250);
  }
  throw new Error(`No verification email for ${email}`);
}

/** Signs a user up and verifies them through the emailed link, or signs in. */
async function account(name, email) {
  const client = new Client();
  const signIn = await client.call('POST', '/api/auth/sign-in/email', {
    email,
    password: PASSWORD,
  });
  if (signIn.status === 200) return client;
  const signUp = await client.call('POST', '/api/auth/sign-up/email', {
    name,
    email,
    password: PASSWORD,
    callbackURL: `${API}/`,
  });
  if (signUp.status >= 400 && signUp.data?.code !== 'EMAIL_NOT_VERIFIED') {
    throw new Error(
      `sign-up ${email}: ${signUp.status} ${JSON.stringify(signUp.data)}`,
    );
  }
  const verified = await fetch(await verificationLink(email), {
    redirect: 'manual',
  });
  if (verified.status !== 302)
    throw new Error(`verification for ${email} returned ${verified.status}`);
  await client.ok('POST', '/api/auth/sign-in/email', {
    email,
    password: PASSWORD,
  });
  return client;
}

function promoteToSuperAdmin(email) {
  // Bootstrap only: the API cannot create the first administrator.
  const sql = `UPDATE auth."user" SET role = 'super_admin' WHERE email = '${email.replace(/'/g, "''")}'`;
  execFileSync(
    'docker',
    [
      'compose',
      '--env-file',
      'infra/compose/.env.development',
      '-f',
      'infra/compose/compose.yaml',
      'exec',
      '-T',
      'postgres',
      'psql',
      '-U',
      'postgres',
      '-d',
      'order_flow',
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      sql,
    ],
    { cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit'] },
  );
}

const CATEGORIES = [
  'Home & Kitchen',
  'Coffee & Tea',
  'Stationery',
  'Bags & Travel',
];

const MERCHANTS = [
  {
    owner: ['Nora Northwind', 'north@orderflow.test'],
    store: 'Northwind Goods',
    description:
      'Everyday objects for the kitchen and the desk, made to last and easy to love.',
    phone: '+14155550101',
    country: 'US',
    products: [
      [
        'NW-MUG-01',
        'Harbor Ceramic Mug',
        'Home & Kitchen',
        2400,
        'mug',
        'Stoneware mug that keeps coffee warm. Holds 350 ml.',
        40,
      ],
      [
        'NW-NOTE-01',
        'Dot Grid Notebook',
        'Stationery',
        1800,
        'notebook',
        'A5 notebook with 160 numbered dot grid pages.',
        75,
      ],
      [
        'NW-PEN-03',
        'Fineliner Pen Set',
        'Stationery',
        1200,
        'pens',
        'Three archival fineliners: 0.3, 0.5 and 0.8 mm.',
        120,
      ],
      [
        'NW-CNDL-01',
        'Cedar Soy Candle',
        'Home & Kitchen',
        3200,
        'candle',
        'Hand-poured soy candle with a cedar and citrus scent. 45 hours.',
        3,
      ],
    ],
  },
  {
    owner: ['Hari Harbor', 'harbor@orderflow.test'],
    store: 'Harbor Coffee Co',
    description:
      'Small-batch roasted coffee and the tools to brew it well at home.',
    phone: '+442071838750',
    country: 'GB',
    products: [
      [
        'HC-BEAN-ETH',
        'Ethiopia Single Origin Beans',
        'Coffee & Tea',
        1650,
        'beans',
        'Washed Yirgacheffe, light roast. Notes of jasmine and lemon. 250 g.',
        60,
      ],
      [
        'HC-V60-02',
        'Pour-Over Brewer',
        'Coffee & Tea',
        2900,
        'pour-over',
        'Ceramic cone brewer for one to two cups.',
        25,
      ],
      [
        'HC-BOTL-01',
        'Insulated Bottle',
        'Bags & Travel',
        3400,
        'bottle',
        'Double-wall steel bottle, 500 ml. Cold for 24 hours.',
        30,
      ],
      [
        'HC-TOTE-01',
        'Canvas Market Tote',
        'Bags & Travel',
        2200,
        'tote',
        'Heavy cotton canvas tote with an inside pocket.',
        0,
      ],
    ],
  },
];

async function main() {
  console.log(`Seeding ${API}`);
  const admin = await account('Ada Admin', 'admin@orderflow.test');
  promoteToSuperAdmin('admin@orderflow.test');
  // A fresh session carries the new role.
  const adminSession = new Client();
  await adminSession.ok('POST', '/api/auth/sign-in/email', {
    email: 'admin@orderflow.test',
    password: PASSWORD,
  });
  void admin;

  const existing = (
    await adminSession.ok('GET', '/api/v1/admin/categories?limit=100')
  ).items;
  const categoryIds = {};
  for (const name of CATEGORIES) {
    const found = existing.find((c) => c.name === name);
    categoryIds[name] = found
      ? found.id
      : (await adminSession.ok('POST', '/api/v1/admin/categories', { name }))
          .id;
  }

  for (const merchant of MERCHANTS) {
    const [ownerName, email] = merchant.owner;
    const client = await account(ownerName, email);
    let organizations = await client.ok('GET', '/api/auth/organization/list');
    if (organizations.length === 0) {
      const mine = await client.call('GET', '/api/v1/merchant-applications/me');
      const application =
        mine.status === 200
          ? mine.data
          : await client.ok('POST', '/api/v1/merchant-applications', {
              proposedStoreName: merchant.store,
              businessDescription: merchant.description,
              contactPhone: merchant.phone,
              countryCode: merchant.country,
            });
      if (application.status === 'pending') {
        await adminSession.ok(
          'POST',
          `/api/v1/admin/merchant-applications/${application.id}/approve`,
          {},
        );
      }
      organizations = await client.ok('GET', '/api/auth/organization/list');
    }
    const organizationId = organizations[0].id;
    const base = `/api/v1/organizations/${organizationId}`;
    const store = await client.ok('GET', `${base}/store`);
    if (store.description !== merchant.description)
      await client.ok('PATCH', `${base}/store`, {
        description: merchant.description,
      });
    if (store.status === 'draft')
      await client.ok('POST', `${base}/store/publish`, {});

    const products = (await client.ok('GET', `${base}/products?limit=100`))
      .items;
    for (const [
      sku,
      name,
      category,
      priceMinor,
      image,
      description,
      stock,
    ] of merchant.products) {
      let product = products.find((p) => p.sku === sku);
      if (!product) {
        product = await client.ok('POST', `${base}/products`, {
          categoryId: categoryIds[category],
          sku,
          name,
          description,
          priceMinor,
          images: [{ url: `${SHOP}/demo/${image}.svg`, alt: name }],
        });
      }
      if (product.status === 'draft')
        await client.ok('POST', `${base}/products/${product.id}/publish`, {});
      const level = await client.ok('GET', `${base}/inventory/${product.id}`);
      if (level.onHand < stock) {
        await client.ok('POST', `${base}/inventory/${product.id}/adjustments`, {
          operationId: randomUUID(),
          type: 'increase',
          quantity: stock - level.onHand,
          reason: 'Initial stock',
        });
      }
    }
    console.log(
      `  ${merchant.store}: active with ${merchant.products.length} products`,
    );
  }

  await account('Casey Customer', 'customer@orderflow.test');
  console.log(
    `Done. Accounts (password ${PASSWORD}): admin@orderflow.test (super_admin), north@orderflow.test, harbor@orderflow.test, customer@orderflow.test`,
  );
}

await main();

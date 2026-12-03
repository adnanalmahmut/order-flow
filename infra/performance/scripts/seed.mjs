import { createHash } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCatalogTitles, getDatasetProfile, SEARCH_VOCABULARY } from '../fixtures/datasets.mjs';
import { createPrng } from '../fixtures/prng.mjs';
import { loadApiDependencies } from '../lib/api-deps.mjs';
import { loadPerfEnv, REPO_ROOT } from '../lib/env.mjs';
import {
  acquireOperationLock,
  assertPerfOptIn,
  assertSafePerfDatabaseUrl,
  assertSafePerfRedisUrl,
  verifyLiveDatabaseIdentity,
  verifyLiveSimulatorIdentity,
} from '../lib/safety.mjs';

const SYNTHETIC_PASSWORD = 'PerfBench123!';
const BATCH_SIZE = 500;

function parseArgs(argv) {
  let dataset = 'smoke';
  let seed = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dataset' && argv[i + 1]) {
      dataset = argv[i + 1];
      i += 1;
    } else if (arg === '--seed' && argv[i + 1]) {
      seed = Number(argv[i + 1]);
      i += 1;
    }
  }
  return { dataset, seed };
}

async function insertBatch(client, tableSql, columns, rows) {
  if (rows.length === 0) return;
  for (let offset = 0; offset < rows.length; offset += BATCH_SIZE) {
    const slice = rows.slice(offset, offset + BATCH_SIZE);
    const values = [];
    const placeholders = slice.map((row, rowIdx) => {
      const base = rowIdx * columns.length;
      for (const cell of row) {
        values.push(cell);
      }
      const cols = columns.map((_, colIdx) => `$${base + colIdx + 1}`).join(', ');
      return `(${cols})`;
    });
    const sql = `INSERT INTO ${tableSql} (${columns.join(', ')}) VALUES ${placeholders.join(', ')}`;
    await client.query(sql, values);
  }
}

async function truncatePerfDatabase(pool) {
  const statement = `
    TRUNCATE
      inbox_messages,
      outbox_dead_letter_audits,
      outbox_deliveries,
      outbox_events,
      payment_provider_events,
      payment_gateway_operations,
      payment_refunds,
      payments,
      inventory_reservation_events,
      inventory_reservations,
      inventory_movements,
      inventory_items,
      order_items,
      store_orders,
      checkouts,
      cart_items,
      carts,
      product_images,
      products,
      categories,
      merchant_applications,
      stores,
      auth.member,
      auth.invitation,
      auth.organization,
      auth.session,
      auth.account,
      auth.verification,
      auth."user"
    CASCADE
  `;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await pool.query(statement);
      return;
    } catch (error) {
      if (error?.code !== '40P01' || attempt >= 5) {
        throw error;
      }
      await new Promise((r) => setTimeout(r, 75 * attempt));
    }
  }
}

export async function runSeed(options = {}) {
  const env = loadPerfEnv(options.envOverrides);
  assertPerfOptIn(env, { destructive: true });

  const { dbName } = assertSafePerfDatabaseUrl(env.PERF_DATABASE_URL);
  assertSafePerfRedisUrl(env.PERF_REDIS_URL);
  assertSafePerfRedisUrl(env.PERF_QUEUE_REDIS_URL);

  const opLock = acquireOperationLock(
    resolve(REPO_ROOT, '.perf-results'),
    `seed-${options.dataset ?? 'smoke'}`,
    { operation: 'perf_seed', lockToken: options.lockToken },
  );

  const profile = getDatasetProfile(options.dataset ?? 'smoke');
  const seedValue = Number.isFinite(options.seed) && options.seed !== null
    ? Number(options.seed)
    : Number(env.PERF_SEED || 20261202);
  const prng = createPrng(seedValue);

  const { Pool, Redis, hashPassword } = await loadApiDependencies();
  const pool = new Pool({ connectionString: env.PERF_DATABASE_URL });
  const redis = new Redis(env.PERF_REDIS_URL, {
    maxRetriesPerRequest: 2,
    connectTimeout: 5_000,
  });
  const queueRedis =
    env.PERF_QUEUE_REDIS_URL !== env.PERF_REDIS_URL
      ? new Redis(env.PERF_QUEUE_REDIS_URL, {
          maxRetriesPerRequest: 2,
          connectTimeout: 5_000,
        })
      : null;

  try {
    await verifyLiveDatabaseIdentity(pool, dbName);
    await verifyLiveSimulatorIdentity(
      env.PERF_SIMULATOR_URL,
      env.PERF_SIMULATOR_IDENTITY,
      env.PERF_PAYMENTS_SIMULATED_SCOPE,
    );

    // Clear isolated perf Redis and simulator state before re-seeding.
    await redis.flushdb();
    if (queueRedis) {
      await queueRedis.flushdb();
    }
    const simResetRes = await fetch(`${env.PERF_SIMULATOR_URL.replace(/\/+$/, '')}/control/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', connection: 'close' },
      body: JSON.stringify({ expectedIdentity: env.PERF_SIMULATOR_IDENTITY }),
    });
    if (!simResetRes.ok) {
      throw new Error(`Simulator reset failed with HTTP ${simResetRes.status}`);
    }

    await truncatePerfDatabase(pool);

    const passwordHash = await hashPassword(SYNTHETIC_PASSWORD);
    const baseTime = new Date('2026-11-01T00:00:00.000Z');

    const adminUser = {
      id: `perf-admin-${prng.nextUuid()}`,
      name: 'Perf Admin',
      email: `perf-admin-${profile.name}@perf.example.test`,
      role: 'admin',
    };

    const userRows = [];
    const accountRows = [];
    const orgRows = [];
    const memberRows = [];
    const storeRows = [];
    const applicationRows = [];
    const categoryRows = [];
    const productRows = [];
    const imageRows = [];
    const inventoryRows = [];
    const movementRows = [];

    const pushUser = (u) => {
      userRows.push([u.id, u.name, u.email, true, u.role, false, 'en', baseTime, baseTime]);
      accountRows.push([
        `acct-${prng.nextUuid()}`,
        u.id,
        'credential',
        u.id,
        passwordHash,
        baseTime,
        baseTime,
      ]);
    };

    pushUser(adminUser);

    const merchants = [];
    const storesList = [];
    for (let i = 0; i < profile.stores; i += 1) {
      const ownerId = `perf-merchant-${i + 1}-${prng.nextUuid()}`;
      const orgId = `perf-org-${i + 1}-${prng.nextUuid()}`;
      const storeId = prng.nextUuid();
      const slug = `perf-store-${i + 1}-${storeId.slice(0, 8)}`;
      const storeName = `Perf Store ${i + 1}`;
      const email = `merchant-${i + 1}@perf.example.test`;

      const merchant = {
        userId: ownerId,
        email,
        password: SYNTHETIC_PASSWORD,
        organizationId: orgId,
        storeId,
        storeSlug: slug,
      };
      merchants.push(merchant);
      storesList.push({ id: storeId, organizationId: orgId, name: storeName, slug });

      pushUser({ id: ownerId, name: `Merchant ${i + 1}`, email, role: 'user' });
      orgRows.push([orgId, `${storeName} Org`, `${slug}-org`, baseTime]);
      memberRows.push([prng.nextUuid(), orgId, ownerId, 'owner', baseTime]);
      storeRows.push([
        storeId,
        orgId,
        ownerId,
        'owner',
        storeName,
        slug,
        `Synthetic performance store ${i + 1}`,
        'active',
        'USD',
        baseTime,
        baseTime,
      ]);
      applicationRows.push([
        prng.nextUuid(),
        ownerId,
        storeName,
        `Synthetic business application for ${storeName}`,
        '+15550100000',
        'US',
        'approved',
        adminUser.id,
        baseTime,
        storeId,
        baseTime,
        baseTime,
      ]);
    }

    const categoriesList = [];
    for (let i = 0; i < profile.categories; i += 1) {
      const id = prng.nextUuid();
      const name = `Perf Category ${i + 1}`;
      categoriesList.push({ id, name });
      categoryRows.push([id, name, 'active']);
    }

    const customers = [];
    for (let i = 0; i < profile.customers; i += 1) {
      const id = `perf-cust-${i + 1}-${prng.nextUuid()}`;
      const email = `customer-${i + 1}@perf.example.test`;
      customers.push({ userId: id, email, password: SYNTHETIC_PASSWORD });
      pushUser({ id, name: `Customer ${i + 1}`, email, role: 'user' });
    }

    const regularProducts = [];
    const inventoryTrackers = new Map();

    for (let i = 0; i < profile.products; i += 1) {
      const store = storesList[i % storesList.length];
      const category = categoriesList[i % categoriesList.length];
      const productId = prng.nextUuid();
      const sku = `PERF-SKU-${String(i + 1).padStart(6, '0')}`;
      const slug = `perf-prod-${i + 1}-${productId.slice(0, 8)}`;
      const { name, description } = buildCatalogTitles(prng, i);
      const priceMinor = prng.nextInt(5, 199) * 100;

      const product = {
        id: productId,
        organizationId: store.organizationId,
        storeId: store.id,
        categoryId: category.id,
        sku,
        name,
        slug,
        priceMinor,
      };
      regularProducts.push(product);

      productRows.push([
        productId,
        store.organizationId,
        store.id,
        category.id,
        sku,
        name,
        slug,
        description,
        priceMinor,
        'USD',
        'active',
        baseTime,
        baseTime,
      ]);
      imageRows.push([
        productId,
        0,
        `https://cdn.perf.example.test/products/${slug}.jpg`,
        name,
      ]);
      movementRows.push([
        prng.nextUuid(),
        productId,
        store.organizationId,
        store.id,
        prng.nextUuid(),
        'increase',
        profile.initialStock,
        0,
        profile.initialStock,
        1,
        merchants[i % storesList.length].userId,
        'Initial performance fixture stock',
        baseTime,
      ]);
      inventoryTrackers.set(productId, {
        onHand: profile.initialStock,
        version: 1,
      });
    }

    // Dedicated flash-sale product in store 0; never touched by historical checkouts.
    const flashStore = storesList[0];
    const flashCat = categoriesList[0];
    const flashProductId = prng.nextUuid();
    const flashSku = 'PERF-FLASH-0001';
    const flashSlug = `perf-flash-sale-${flashProductId.slice(0, 8)}`;
    const flashProduct = {
      id: flashProductId,
      organizationId: flashStore.organizationId,
      storeId: flashStore.id,
      categoryId: flashCat.id,
      sku: flashSku,
      name: 'Limited Flash Sale Precision Watch',
      slug: flashSlug,
      priceMinor: 4900,
      initialStock: profile.flashSaleStock,
    };

    productRows.push([
      flashProduct.id,
      flashProduct.organizationId,
      flashProduct.storeId,
      flashProduct.categoryId,
      flashProduct.sku,
      flashProduct.name,
      flashProduct.slug,
      'Limited edition flash-sale product reserved exclusively for contention tests.',
      flashProduct.priceMinor,
      'USD',
      'active',
      baseTime,
      baseTime,
    ]);
    imageRows.push([
      flashProduct.id,
      0,
      `https://cdn.perf.example.test/products/${flashProduct.slug}.jpg`,
      flashProduct.name,
    ]);
    movementRows.push([
      prng.nextUuid(),
      flashProduct.id,
      flashProduct.organizationId,
      flashProduct.storeId,
      prng.nextUuid(),
      'increase',
      profile.flashSaleStock,
      0,
      profile.flashSaleStock,
      1,
      merchants[0].userId,
      'Initial flash-sale fixture stock',
      baseTime,
    ]);
    inventoryTrackers.set(flashProduct.id, {
      onHand: profile.flashSaleStock,
      version: 1,
    });

    // Historical checkouts, store_orders, order_items, reservations, reservation_events, payments.
    const checkoutRows = [];
    const storeOrderRows = [];
    const orderItemRows = [];
    const reservationRows = [];
    const reservationEventRows = [];
    const paymentRows = [];

    const customerCartRevisions = new Map();
    const storeLookup = new Map(storesList.map((s) => [s.id, s]));

    for (let i = 0; i < profile.historicalCheckouts; i += 1) {
      const cust = customers[i % customers.length];
      const nextRev = (customerCartRevisions.get(cust.userId) ?? 0) + 1;
      customerCartRevisions.set(cust.userId, nextRev);

      const prod = regularProducts[i % regularProducts.length];
      const tracker = inventoryTrackers.get(prod.id);
      const qty = 1;
      const lineTotal = prod.priceMinor * qty;

      const checkoutId = prng.nextUuid();
      const sourceCartId = createHash('sha256')
        .update(`cart:${cust.userId}`)
        .digest('hex');
      const cartUuid = `${sourceCartId.slice(0, 8)}-${sourceCartId.slice(8, 12)}-4${sourceCartId.slice(13, 16)}-a${sourceCartId.slice(17, 20)}-${sourceCartId.slice(20, 32)}`;

      const createdAt = new Date(baseTime.getTime() + (i + 1) * 1_000);
      const expiresAt = new Date(createdAt.getTime() + 15 * 60_000);
      const settledAt = new Date(createdAt.getTime() + 30_000);

      const mod = i % 10;
      const status = mod < 7 ? 'confirmed' : mod < 9 ? 'expired' : 'cancelled';
      const confirmedAt = status === 'confirmed' ? settledAt : null;
      const cancelledAt = status === 'cancelled' ? settledAt : null;
      const expiredAt = status === 'expired' ? new Date(expiresAt.getTime() + 5_000) : null;

      checkoutRows.push([
        checkoutId,
        cust.userId,
        cartUuid,
        nextRev,
        prng.nextUuid(),
        `seed-fp-${checkoutId}`,
        status,
        lineTotal,
        'USD',
        expiresAt,
        confirmedAt,
        cancelledAt,
        expiredAt,
        createdAt,
        settledAt,
      ]);

      const store = storeLookup.get(prod.storeId);
      const storeOrderId = prng.nextUuid();
      storeOrderRows.push([
        storeOrderId,
        checkoutId,
        store.organizationId,
        store.id,
        store.name,
        store.slug,
        lineTotal,
        'USD',
        createdAt,
      ]);

      const orderItemId = prng.nextUuid();
      orderItemRows.push([
        orderItemId,
        storeOrderId,
        checkoutId,
        store.organizationId,
        store.id,
        prod.id,
        prod.name,
        prod.sku,
        prod.priceMinor,
        qty,
        lineTotal,
        createdAt,
      ]);

      const reservationId = prng.nextUuid();
      const resStatus = status === 'confirmed' ? 'consumed' : 'released';
      reservationRows.push([
        reservationId,
        orderItemId,
        checkoutId,
        prod.id,
        store.organizationId,
        store.id,
        qty,
        resStatus,
        createdAt,
        resStatus === 'released' ? settledAt : null,
        resStatus === 'consumed' ? settledAt : null,
      ]);

      const v1 = tracker.version + 1;
      const v2 = tracker.version + 2;
      const beforeOnHand = tracker.onHand;

      // Event 1: reserved
      reservationEventRows.push([
        prng.nextUuid(),
        reservationId,
        checkoutId,
        prod.id,
        store.organizationId,
        store.id,
        'reserved',
        qty,
        beforeOnHand,
        beforeOnHand,
        0,
        qty,
        v1,
        cust.userId,
        createdAt,
      ]);

      // Event 2: consumed or released
      const afterOnHand = status === 'confirmed' ? beforeOnHand - qty : beforeOnHand;
      reservationEventRows.push([
        prng.nextUuid(),
        reservationId,
        checkoutId,
        prod.id,
        store.organizationId,
        store.id,
        resStatus,
        qty,
        beforeOnHand,
        afterOnHand,
        qty,
        0,
        v2,
        cust.userId,
        settledAt,
      ]);

      tracker.onHand = afterOnHand;
      tracker.version = v2;

      if (status === 'confirmed') {
        paymentRows.push([
          prng.nextUuid(),
          checkoutId,
          cust.userId,
          'simulated',
          env.PERF_PAYMENTS_SIMULATED_SCOPE,
          `pi_sim_seed_${checkoutId}`,
          lineTotal,
          'USD',
          'captured',
          'applied',
          lineTotal,
          settledAt,
          settledAt,
          false,
          0,
          createdAt,
          settledAt,
        ]);
      }
    }

    for (const prod of regularProducts) {
      const tracker = inventoryTrackers.get(prod.id);
      inventoryRows.push([
        prod.id,
        prod.organizationId,
        prod.storeId,
        tracker.onHand,
        0,
        tracker.version,
        baseTime,
      ]);
    }
    const flashTracker = inventoryTrackers.get(flashProduct.id);
    inventoryRows.push([
      flashProduct.id,
      flashProduct.organizationId,
      flashProduct.storeId,
      flashTracker.onHand,
      0,
      flashTracker.version,
      baseTime,
    ]);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      await insertBatch(
        client,
        'auth."user"',
        ['id', 'name', 'email', 'email_verified', 'role', 'banned', 'preferred_locale', 'created_at', 'updated_at'],
        userRows,
      );
      await insertBatch(
        client,
        'auth.account',
        ['id', 'account_id', 'provider_id', 'user_id', 'password', 'created_at', 'updated_at'],
        accountRows,
      );
      await insertBatch(
        client,
        'auth.organization',
        ['id', 'name', 'slug', 'created_at'],
        orgRows,
      );
      await insertBatch(
        client,
        'auth.member',
        ['id', 'organization_id', 'user_id', 'role', 'created_at'],
        memberRows,
      );
      await insertBatch(
        client,
        'stores',
        ['id', 'organization_id', 'owner_user_id', 'owner_role', 'name', 'slug', 'description', 'status', 'currency', 'created_at', 'updated_at'],
        storeRows,
      );
      await insertBatch(
        client,
        'merchant_applications',
        ['id', 'applicant_user_id', 'proposed_store_name', 'business_description', 'contact_phone', 'country_code', 'status', 'reviewer_user_id', 'reviewed_at', 'approved_store_id', 'created_at', 'updated_at'],
        applicationRows,
      );
      await insertBatch(
        client,
        'categories',
        ['id', 'name', 'status'],
        categoryRows,
      );
      await insertBatch(
        client,
        'products',
        ['id', 'organization_id', 'store_id', 'category_id', 'sku', 'name', 'slug', 'description', 'price_minor', 'currency', 'status', 'created_at', 'updated_at'],
        productRows,
      );
      await insertBatch(
        client,
        'product_images',
        ['product_id', 'position', 'url', 'alt'],
        imageRows,
      );
      await insertBatch(
        client,
        'inventory_items',
        ['product_id', 'organization_id', 'store_id', 'on_hand', 'reserved', 'version', 'updated_at'],
        inventoryRows,
      );
      await insertBatch(
        client,
        'inventory_movements',
        ['id', 'product_id', 'organization_id', 'store_id', 'operation_id', 'type', 'quantity_change', 'before_quantity', 'after_quantity', 'version', 'actor_user_id', 'reason', 'created_at'],
        movementRows,
      );
      await insertBatch(
        client,
        'checkouts',
        ['id', 'customer_user_id', 'source_cart_id', 'source_cart_revision', 'idempotency_key', 'request_fingerprint', 'status', 'total_amount_minor', 'currency', 'reservation_expires_at', 'confirmed_at', 'cancelled_at', 'expired_at', 'created_at', 'updated_at'],
        checkoutRows,
      );
      await insertBatch(
        client,
        'store_orders',
        ['id', 'checkout_id', 'organization_id', 'store_id', 'store_name_snapshot', 'store_slug_snapshot', 'subtotal_minor', 'currency', 'created_at'],
        storeOrderRows,
      );
      await insertBatch(
        client,
        'order_items',
        ['id', 'store_order_id', 'checkout_id', 'organization_id', 'store_id', 'product_id', 'product_name_snapshot', 'sku_snapshot', 'unit_price_minor', 'quantity', 'line_total_minor', 'created_at'],
        orderItemRows,
      );
      await insertBatch(
        client,
        'inventory_reservations',
        ['id', 'order_item_id', 'checkout_id', 'product_id', 'organization_id', 'store_id', 'reserved_quantity', 'status', 'created_at', 'released_at', 'consumed_at'],
        reservationRows,
      );
      await insertBatch(
        client,
        'inventory_reservation_events',
        ['id', 'reservation_id', 'checkout_id', 'product_id', 'organization_id', 'store_id', 'event_type', 'quantity', 'before_on_hand', 'after_on_hand', 'before_reserved', 'after_reserved', 'inventory_version', 'actor_user_id', 'created_at'],
        reservationEventRows,
      );
      await insertBatch(
        client,
        'payments',
        ['id', 'checkout_id', 'customer_user_id', 'provider', 'provider_scope', 'provider_payment_id', 'expected_amount_minor', 'currency', 'collection_status', 'application_status', 'captured_amount_minor', 'captured_at', 'applied_at', 'review_required', 'reconcile_fence_token', 'created_at', 'updated_at'],
        paymentRows,
      );

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    await pool.query('ANALYZE');

    const invariantCheck = await pool.query(
      `SELECT
        (SELECT count(*)::int FROM inventory_items WHERE on_hand < 0 OR reserved < 0 OR reserved > on_hand) AS invalid_inventory,
        (SELECT on_hand FROM inventory_items WHERE product_id = $1) AS flash_on_hand,
        (SELECT reserved FROM inventory_items WHERE product_id = $1) AS flash_reserved
      `,
      [flashProduct.id],
    );
    const inv = invariantCheck.rows[0];
    if (
      inv.invalid_inventory !== 0 ||
      inv.flash_on_hand !== profile.flashSaleStock ||
      inv.flash_reserved !== 0
    ) {
      throw new Error(`Seeded inventory invariant failed: ${JSON.stringify(inv)}`);
    }

    const manifest = {
      schemaVersion: 1,
      dataset: profile.name,
      seed: seedValue,
      seededAt: new Date().toISOString(),
      password: SYNTHETIC_PASSWORD,
      counts: {
        stores: storesList.length,
        categories: categoriesList.length,
        regularProducts: regularProducts.length,
        totalProducts: regularProducts.length + 1,
        customers: customers.length,
        historicalCheckouts: checkoutRows.length,
        flashSaleStock: profile.flashSaleStock,
      },
      admin: {
        userId: adminUser.id,
        email: adminUser.email,
        password: SYNTHETIC_PASSWORD,
      },
      merchants,
      stores: storesList,
      categories: categoriesList,
      searchTerms: SEARCH_VOCABULARY,
      flashSaleProduct: flashProduct,
      products: regularProducts,
      customers,
    };

    const manifestsDir = resolve(REPO_ROOT, '.perf-results/manifests');
    await mkdir(manifestsDir, { recursive: true });
    const manifestPath = resolve(manifestsDir, `${profile.name}.json`);
    const tmpPath = `${manifestPath}.tmp.${process.pid}`;
    await writeFile(tmpPath, JSON.stringify(manifest, null, 2));
    await rename(tmpPath, manifestPath);

    return { manifestPath, manifest };
  } finally {
    if (queueRedis) {
      await queueRedis.quit().catch(() => queueRedis.disconnect());
    }
    await redis.quit().catch(() => redis.disconnect());
    await pool.end();
    opLock.release();
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const { dataset, seed } = parseArgs(process.argv.slice(2));
  const { manifestPath, manifest } = await runSeed({ dataset, seed });
  console.log(
    JSON.stringify({
      event: 'perf_seed_completed',
      dataset: manifest.dataset,
      seed: manifest.seed,
      counts: manifest.counts,
      manifestPath,
    }),
  );
}

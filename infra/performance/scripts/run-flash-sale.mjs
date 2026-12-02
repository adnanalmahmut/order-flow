import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadApiDependencies } from '../lib/api-deps.mjs';
import { loadPerfEnv, REPO_ROOT } from '../lib/env.mjs';
import {
  assertApprovedTargetUrl,
  assertPerfOptIn,
  assertSafePerfDatabaseUrl,
  verifyLiveDatabaseIdentity,
  verifyLiveSimulatorIdentity,
} from '../lib/safety.mjs';
import { runK6Scenario } from './run-k6.mjs';
import { runSeed } from './seed.mjs';
import { verifyDatabaseInvariants, waitForBacklogDrain } from './verify-invariants.mjs';

function cookieHeaderFromResponse(res) {
  const cookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  return cookies.map((c) => c.split(';')[0].trim()).filter(Boolean).join('; ');
}

async function apiJson(baseUrl, origin, method, path, opts = {}) {
  const headers = {
    Accept: 'application/json',
    Origin: origin,
    ...(opts.cookie ? { Cookie: opts.cookie } : {}),
    ...(opts.idempotencyKey ? { 'Idempotency-Key': opts.idempotencyKey } : {}),
    ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
  };
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
  }
  return { status: res.status, body: json, cookie: cookieHeaderFromResponse(res) };
}

async function mapConcurrent(items, concurrency, fn) {
  const results = new Array(items.length);
  let nextIdx = 0;
  async function worker() {
    while (true) {
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return results;
}

export async function runFlashSaleCampaign(options = {}) {
  const env = loadPerfEnv({
    ...options.envOverrides,
    ORDERFLOW_PERF_ALLOW_DESTRUCTIVE: 'true',
  });
  assertPerfOptIn(env, { destructive: true });
  assertApprovedTargetUrl(env.PERF_BASE_URL, 'PERF_BASE_URL');
  assertApprovedTargetUrl(env.PERF_SIMULATOR_URL, 'PERF_SIMULATOR_URL');
  const { dbName } = assertSafePerfDatabaseUrl(env.PERF_DATABASE_URL);

  const contenderCount = Number(options.contenders ?? 1000);
  const vus = Number(options.vus ?? 50);

  await runSeed({
    dataset: 'flash-sale',
    seed: options.seed,
    envOverrides: {
      ...options.envOverrides,
      ORDERFLOW_PERF_ALLOW_DESTRUCTIVE: 'true',
    },
  });

  const manifest = JSON.parse(
    readFileSync(
      resolve(REPO_ROOT, '.perf-results/manifests/flash-sale.json'),
      'utf8',
    ),
  );
  const flashProduct = manifest.flashSaleProduct;
  const contenders = manifest.customers.slice(0, contenderCount);
  if (contenders.length < contenderCount) {
    throw new Error(
      `Need ${contenderCount} customers in flash-sale manifest, got ${contenders.length}`,
    );
  }

  console.log(
    `Preparing ${contenders.length} distinct flash-sale customers (carts + quotes)...`,
  );
  const prepStarted = Date.now();
  let preparedCount = 0;
  const preparedCustomers = await mapConcurrent(
    contenders,
    6,
    async (customer) => {
      const signInRes = await apiJson(
        env.PERF_BASE_URL,
        env.PERF_BASE_URL,
        'POST',
        '/api/auth/sign-in/email',
        { body: { email: customer.email, password: customer.password } },
      );
      if (signInRes.status !== 200 || !signInRes.cookie) {
        throw new Error(
          `Flash-sale prep sign-in failed for ${customer.email}: HTTP ${signInRes.status}`,
        );
      }

      const cartRes = await apiJson(
        env.PERF_BASE_URL,
        env.PERF_BASE_URL,
        'PUT',
        `/api/v1/cart/items/${flashProduct.id}`,
        { cookie: signInRes.cookie, body: { quantity: 1 } },
      );
      if (cartRes.status !== 200) {
        throw new Error(
          `Flash-sale prep cart put failed for ${customer.email}: HTTP ${cartRes.status}`,
        );
      }

      const quoteRes = await apiJson(
        env.PERF_BASE_URL,
        env.PERF_BASE_URL,
        'POST',
        '/api/v1/checkout/quote',
        { cookie: signInRes.cookie, body: {} },
      );
      if (quoteRes.status !== 200 || !quoteRes.body?.quoteToken) {
        throw new Error(
          `Flash-sale prep quote failed for ${customer.email}: HTTP ${quoteRes.status}`,
        );
      }

      preparedCount += 1;
      if (preparedCount % 200 === 0 || preparedCount === contenders.length) {
        console.log(`Prepared ${preparedCount}/${contenders.length} customers`);
      }

      return {
        userId: customer.userId,
        email: customer.email,
        cookie: signInRes.cookie,
        quoteToken: quoteRes.body.quoteToken,
        idempotencyKey: randomUUID(),
      };
    },
  );
  const prepElapsedMs = Date.now() - prepStarted;

  const manifestsDir = resolve(REPO_ROOT, '.perf-results/manifests');
  mkdirSync(manifestsDir, { recursive: true });
  const preparedPath = resolve(manifestsDir, 'flash-sale-prepared.json');
  writeFileSync(
    preparedPath,
    JSON.stringify({
      dataset: 'flash-sale',
      seed: manifest.seed,
      flashProductId: flashProduct.id,
      expectedStock: flashProduct.initialStock,
      customers: preparedCustomers,
    }),
  );
  chmodSync(preparedPath, 0o644);

  const runId =
    options.runId ||
    `flash-sale-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  const k6Outcome = await runK6Scenario({
    scenario: 'flash-sale',
    dataset: 'flash-sale',
    runId,
    vus: String(vus),
    resetPgStats: true,
    envOverrides: options.envOverrides,
    extraEnv: {
      PERF_PREPARED_MANIFEST_PATH: '/results/manifests/flash-sale-prepared.json',
    },
  });

  // 1. Verify post-contention invariants (before capture)
  const postContentionInvariants = await verifyDatabaseInvariants({
    flashProductId: flashProduct.id,
    expectedFlashReserved: flashProduct.initialStock,
    expectedFlashOnHand: flashProduct.initialStock,
    expectedFlashConsumed: 0,
    envOverrides: options.envOverrides,
  });

  // 2. Separate capture phase for the 100 winning checkouts
  const { Pool } = await loadApiDependencies();
  const pool = new Pool({ connectionString: env.PERF_DATABASE_URL });
  let winners = [];
  try {
    await verifyLiveDatabaseIdentity(pool, dbName);
    await verifyLiveSimulatorIdentity(
      env.PERF_SIMULATOR_URL,
      env.PERF_SIMULATOR_IDENTITY,
      env.PERF_PAYMENTS_SIMULATED_SCOPE,
    );

    const cookieByUserId = new Map(
      preparedCustomers.map((c) => [c.userId, c.cookie]),
    );
    const { rows } = await pool.query(
      `
      SELECT DISTINCT c.id AS checkout_id, c.customer_user_id
      FROM checkouts c
      JOIN inventory_reservations ir ON ir.checkout_id = c.id
      WHERE ir.product_id = $1 AND ir.status = 'held'
      ORDER BY c.id
      `,
      [flashProduct.id],
    );
    winners = rows.map((r) => ({
      checkoutId: r.checkout_id,
      cookie: cookieByUserId.get(r.customer_user_id),
    }));

    if (winners.length !== flashProduct.initialStock) {
      throw new Error(
        `Expected ${flashProduct.initialStock} winning checkouts, found ${winners.length}`,
      );
    }

    console.log(`Executing separate payment & capture phase for ${winners.length} winners...`);
    const captureStarted = Date.now();
    await mapConcurrent(winners, 10, async (w) => {
      const payRes = await apiJson(
        env.PERF_BASE_URL,
        env.PERF_BASE_URL,
        'POST',
        `/api/v1/checkouts/${w.checkoutId}/payment`,
        { cookie: w.cookie, body: {} },
      );
      if (payRes.status !== 200 && payRes.status !== 202) {
        throw new Error(
          `Payment initiation failed for ${w.checkoutId}: HTTP ${payRes.status}`,
        );
      }

      const capRes = await fetch(
        `${env.PERF_SIMULATOR_URL.replace(/\/+$/, '')}/control/intents/capture-by-correlation`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', connection: 'close' },
          body: JSON.stringify({ checkoutId: w.checkoutId }),
        },
      );
      if (!capRes.ok) {
        throw new Error(
          `Simulator capture failed for ${w.checkoutId}: HTTP ${capRes.status}`,
        );
      }
    });

    const drain = await waitForBacklogDrain({
      timeoutMs: 120_000,
      envOverrides: options.envOverrides,
    });
    if (!drain.drained) {
      throw new Error(
        `Flash-sale capture phase did not drain within 120s: ${JSON.stringify(drain)}`,
      );
    }

    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const { rows: pendingRows } = await pool.query(
        `
        SELECT count(*)::int AS pending
        FROM checkouts c
        JOIN inventory_reservations ir ON ir.checkout_id = c.id
        WHERE ir.product_id = $1 AND c.status <> 'confirmed'
        `,
        [flashProduct.id],
      );
      if (pendingRows[0].pending === 0) break;
      await new Promise((r) => setTimeout(r, 500));
    }

    const captureElapsedMs = Date.now() - captureStarted;
    const postCaptureInvariants = await verifyDatabaseInvariants({
      flashProductId: flashProduct.id,
      expectedFlashReserved: 0,
      expectedFlashOnHand: 0,
      expectedFlashConsumed: flashProduct.initialStock,
      envOverrides: options.envOverrides,
    });

    const flashReport = {
      schemaVersion: 1,
      runId,
      prepElapsedMs,
      contenders: contenders.length,
      vus,
      expectedUnits: flashProduct.initialStock,
      k6Summary: k6Outcome.report.k6Summary,
      postContentionInvariants,
      capturePhase: {
        winners: winners.length,
        captureAndDrainMs: captureElapsedMs,
        drain,
      },
      postCaptureInvariants,
    };

    const reportPath = resolve(k6Outcome.runDir, 'flash-sale-report.json');
    writeFileSync(reportPath, JSON.stringify(flashReport, null, 2));
    return { runId, runDir: k6Outcome.runDir, flashReport };
  } finally {
    await pool.end();
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const { runId, runDir, flashReport } = await runFlashSaleCampaign();
  console.log(
    JSON.stringify({
      event: 'perf_flash_sale_passed',
      runId,
      runDir,
      successfulReservations:
        flashReport.k6Summary?.throughput?.successfulCheckoutsTotal,
      stockConflicts: flashReport.k6Summary?.outcomes?.businessConflicts,
      unexpectedFailures: flashReport.k6Summary?.outcomes?.unexpectedFailures,
      postContentionFlash: flashReport.postContentionInvariants.flashSummary,
      postCaptureFlash: flashReport.postCaptureInvariants.flashSummary,
    }),
  );
}

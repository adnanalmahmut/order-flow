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

function cookieFromRes(res) {
  const list = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  return list.map((c) => c.split(';')[0].trim()).filter(Boolean).join('; ');
}

async function apiJson(baseUrl, origin, method, path, opts = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      Accept: 'application/json',
      Origin: origin,
      ...(opts.cookie ? { Cookie: opts.cookie } : {}),
      ...(opts.idempotencyKey ? { 'Idempotency-Key': opts.idempotencyKey } : {}),
      ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  return {
    status: res.status,
    body: text ? JSON.parse(text) : null,
    cookie: cookieFromRes(res),
  };
}

export async function runDuplicateEventsCampaign(options = {}) {
  const env = loadPerfEnv({
    ...options.envOverrides,
    ORDERFLOW_PERF_ALLOW_DESTRUCTIVE: 'true',
  });
  assertPerfOptIn(env, { destructive: true });
  assertApprovedTargetUrl(env.PERF_BASE_URL, 'PERF_BASE_URL');
  assertApprovedTargetUrl(env.PERF_SIMULATOR_URL, 'PERF_SIMULATOR_URL');
  const { dbName } = assertSafePerfDatabaseUrl(env.PERF_DATABASE_URL);

  const paymentCount = Number(options.payments ?? 20);
  const eventsPerPayment = Number(options.eventsPerPayment ?? 5);
  const lateEventsPerPayment = Number(options.lateEventsPerPayment ?? 3);

  const insertDuplicateEvents = async (pool, paymentRows, countPerPayment, prefix) => {
    const values = [];
    const placeholders = [];
    let firstEventId = null;
    let count = 0;

    for (const row of paymentRows) {
      for (let e = 0; e < countPerPayment; e += 1) {
        const idx = values.length;
        const providerEventId = `${prefix}_${row.id.slice(0, 8)}_${e}_${randomUUID().slice(0, 8)}`;
        if (!firstEventId) firstEventId = providerEventId;
        values.push(
          randomUUID(),
          'simulated',
          env.PERF_PAYMENTS_SIMULATED_SCOPE,
          providerEventId,
          'payment_intent.succeeded',
          'payment_intent',
          row.provider_payment_id,
          row.id,
          row.id,
          row.checkout_id,
        );
        placeholders.push(
          `($${idx + 1}, $${idx + 2}, $${idx + 3}, $${idx + 4}, $${idx + 5}, $${idx + 6}, $${idx + 7}, $${idx + 8}, $${idx + 9}, $${idx + 10}, 'received', 0, clock_timestamp() - interval '1 second')`,
        );
        count += 1;
      }
    }

    await pool.query(
      `
      INSERT INTO payment_provider_events (
        id, provider, provider_scope, provider_event_id, event_type,
        provider_object_type, provider_object_id, payment_id,
        correlation_payment_id, correlation_checkout_id,
        processing_status, attempt_count, next_attempt_at
      ) VALUES ${placeholders.join(', ')}
      `,
      values,
    );

    return { count, firstEventId };
  };

  await runSeed({
    dataset: 'smoke',
    seed: options.seed,
    envOverrides: {
      ...options.envOverrides,
      ORDERFLOW_PERF_ALLOW_DESTRUCTIVE: 'true',
    },
  });

  const manifest = JSON.parse(
    readFileSync(resolve(REPO_ROOT, '.perf-results/manifests/smoke.json'), 'utf8'),
  );

  const adminLogin = await apiJson(
    env.PERF_BASE_URL,
    env.PERF_BASE_URL,
    'POST',
    '/api/auth/sign-in/email',
    { body: { email: manifest.admin.email, password: manifest.admin.password } },
  );
  if (adminLogin.status !== 200 || !adminLogin.cookie) {
    throw new Error(`Admin sign-in failed: HTTP ${adminLogin.status}`);
  }

  const createdPayments = [];
  for (let i = 0; i < paymentCount; i += 1) {
    const customer = manifest.customers[i % manifest.customers.length];
    const product = manifest.products[i % manifest.products.length];
    const login = await apiJson(
      env.PERF_BASE_URL,
      env.PERF_BASE_URL,
      'POST',
      '/api/auth/sign-in/email',
      { body: { email: customer.email, password: customer.password } },
    );
    if (login.status !== 200) throw new Error(`Customer login failed: ${login.status}`);

    const put = await apiJson(
      env.PERF_BASE_URL,
      env.PERF_BASE_URL,
      'PUT',
      `/api/v1/cart/items/${product.id}`,
      { cookie: login.cookie, body: { quantity: 1 } },
    );
    if (put.status !== 200) throw new Error(`Cart put failed: ${put.status}`);

    const quote = await apiJson(
      env.PERF_BASE_URL,
      env.PERF_BASE_URL,
      'POST',
      '/api/v1/checkout/quote',
      { cookie: login.cookie, body: {} },
    );
    if (quote.status !== 200 || !quote.body?.quoteToken) {
      throw new Error(`Quote failed: ${quote.status}`);
    }

    const chk = await apiJson(
      env.PERF_BASE_URL,
      env.PERF_BASE_URL,
      'POST',
      '/api/v1/checkouts',
      {
        cookie: login.cookie,
        idempotencyKey: randomUUID(),
        body: { quoteToken: quote.body.quoteToken },
      },
    );
    if (chk.status !== 201) throw new Error(`Checkout failed: ${chk.status}`);

    const pay = await apiJson(
      env.PERF_BASE_URL,
      env.PERF_BASE_URL,
      'POST',
      `/api/v1/checkouts/${chk.body.id}/payment`,
      { cookie: login.cookie, body: {} },
    );
    if (pay.status !== 200 && pay.status !== 202) {
      throw new Error(`Payment initiation failed: ${pay.status}`);
    }

    const capRes = await fetch(
      `${env.PERF_SIMULATOR_URL.replace(/\/+$/, '')}/control/intents/capture-by-correlation`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', connection: 'close' },
        body: JSON.stringify({ checkoutId: chk.body.id }),
      },
    );
    if (!capRes.ok) {
      throw new Error(`Simulator capture failed: HTTP ${capRes.status}`);
    }

    createdPayments.push({
      checkoutId: chk.body.id,
      paymentId: pay.body.payment.id,
    });
  }

  const { Pool } = await loadApiDependencies();
  const pool = new Pool({ connectionString: env.PERF_DATABASE_URL });
  let duplicateConstraintBlocked = false;
  let injectedEvents = 0;

  try {
    await verifyLiveDatabaseIdentity(pool, dbName);
    await verifyLiveSimulatorIdentity(
      env.PERF_SIMULATOR_URL,
      env.PERF_SIMULATOR_IDENTITY,
      env.PERF_PAYMENTS_SIMULATED_SCOPE,
    );

    const { rows: paymentRows } = await pool.query(
      `
      SELECT id, checkout_id, provider_payment_id
      FROM payments
      WHERE id = ANY($1::uuid[])
      `,
      [createdPayments.map((p) => p.paymentId)],
    );

    // Phase 1: Inject 5 competing duplicate provider events per payment while captures settle.
    const phase1 = await insertDuplicateEvents(
      pool,
      paymentRows,
      eventsPerPayment,
      'evt_burst',
    );
    injectedEvents += phase1.count;
    const firstEventId = phase1.firstEventId;

    // Verify exact duplicate provider_event_id is rejected by DB unique constraint.
    try {
      await pool.query(
        `
        INSERT INTO payment_provider_events (
          id, provider, provider_scope, provider_event_id, event_type,
          provider_object_type, provider_object_id
        ) VALUES ($1, 'simulated', $2, $3, 'payment_intent.succeeded', 'payment_intent', $4)
        `,
        [
          randomUUID(),
          env.PERF_PAYMENTS_SIMULATED_SCOPE,
          firstEventId,
          paymentRows[0].provider_payment_id,
        ],
      );
    } catch (err) {
      if (err?.code === '23505') {
        duplicateConstraintBlocked = true;
      } else {
        throw err;
      }
    }
    if (!duplicateConstraintBlocked) {
      throw new Error('Expected duplicate provider_event_id unique constraint 23505');
    }

    // Drain initial burst and wait until ordinary orchestration settles all 20 payments.
    const phase1Drain = await waitForBacklogDrain({
      timeoutMs: 90_000,
      envOverrides: options.envOverrides,
    });
    if (!phase1Drain.drained) {
      throw new Error(
        `Phase 1 duplicate burst did not drain within 90s: ${JSON.stringify(phase1Drain)}`,
      );
    }

    const phase1Deadline = Date.now() + 30_000;
    while (Date.now() < phase1Deadline) {
      const { rows } = await pool.query(
        `
        SELECT
          (SELECT count(*)::int FROM checkouts WHERE id = ANY($1::uuid[]) AND status = 'confirmed') AS confirmed_checkouts,
          (SELECT count(*)::int FROM payment_provider_events WHERE payment_id = ANY($2::uuid[]) AND processing_status IN ('processed', 'ignored')) AS settled_events,
          (SELECT count(*)::int FROM payment_provider_events WHERE payment_id = ANY($2::uuid[]) AND processing_status IN ('received', 'failed', 'review_required')) AS unsettled_events
        `,
        [
          createdPayments.map((p) => p.checkoutId),
          createdPayments.map((p) => p.paymentId),
        ],
      );
      if (
        rows[0].confirmed_checkouts === paymentCount &&
        rows[0].settled_events === phase1.count &&
        rows[0].unsettled_events === 0
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 250));
    }

    // Phase 2: Inject late duplicate events concurrently with admin reconcile burst.
    const phase2 = await insertDuplicateEvents(
      pool,
      paymentRows,
      lateEventsPerPayment,
      'evt_late_burst',
    );
    injectedEvents += phase2.count;

    const manifestsDir = resolve(REPO_ROOT, '.perf-results/manifests');
    mkdirSync(manifestsDir, { recursive: true });
    const prepPath = resolve(manifestsDir, 'duplicate-events-prepared.json');
    writeFileSync(
      prepPath,
      JSON.stringify({
        adminCookie: adminLogin.cookie,
        payments: createdPayments,
      }),
    );
    chmodSync(prepPath, 0o644);

    const runId =
      options.runId ||
      `duplicate-provider-events-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    const k6Res = await runK6Scenario({
      scenario: 'duplicate-provider-events',
      dataset: 'smoke',
      runId,
      vus: '10',
      iterations: '60',
      drainBacklog: true,
      drainTimeoutMs: 90_000,
      verifyInvariants: true,
      resetPgStats: true,
      envOverrides: options.envOverrides,
      extraEnv: {
        PERF_PREPARED_MANIFEST_PATH:
          '/results/manifests/duplicate-events-prepared.json',
      },
    });

    const { rows: summaryRows } = await pool.query(
      `
      SELECT
        (SELECT count(*)::int FROM checkouts WHERE id = ANY($1::uuid[]) AND status = 'confirmed') AS confirmed_checkouts,
        (SELECT count(*)::int FROM payments WHERE id = ANY($2::uuid[]) AND review_required = true) AS review_required_payments,
        (SELECT count(*)::int FROM payment_provider_events WHERE payment_id = ANY($2::uuid[]) AND processing_status IN ('processed', 'ignored')) AS settled_events,
        (SELECT count(*)::int FROM payment_provider_events WHERE payment_id = ANY($2::uuid[]) AND processing_status IN ('received', 'failed', 'review_required')) AS unsettled_events
      `,
      [
        createdPayments.map((p) => p.checkoutId),
        createdPayments.map((p) => p.paymentId),
      ],
    );
    const s = summaryRows[0];
    if (
      s.confirmed_checkouts !== paymentCount ||
      s.review_required_payments !== 0 ||
      s.settled_events !== injectedEvents ||
      s.unsettled_events !== 0
    ) {
      throw new Error(
        `Duplicate provider events post-check failed: ${JSON.stringify({ ...s, expectedSettledEvents: injectedEvents })}`,
      );
    }

    const finalInvariants = await verifyDatabaseInvariants({
      envOverrides: options.envOverrides,
    });
    const dupReport = {
      schemaVersion: 1,
      runId,
      paymentCount,
      injectedEvents,
      duplicateConstraintBlocked,
      postCheck: s,
      finalInvariants,
      k6Summary: k6Res.report.k6Summary,
    };
    writeFileSync(
      resolve(k6Res.runDir, 'duplicate-events-report.json'),
      JSON.stringify(dupReport, null, 2),
    );
    return { runId, runDir: k6Res.runDir, dupReport };
  } finally {
    await pool.end();
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const { runId, runDir, dupReport } = await runDuplicateEventsCampaign();
  console.log(
    JSON.stringify({
      event: 'perf_duplicate_events_passed',
      runId,
      runDir,
      injectedEvents: dupReport.injectedEvents,
      postCheck: dupReport.postCheck,
      outcomes: dupReport.k6Summary?.outcomes,
    }),
  );
}

import { evaluateCampaign, requireAcceptance } from '../lib/acceptance.mjs';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadApiDependencies } from '../lib/api-deps.mjs';
import { loadPerfEnv, REPO_ROOT } from '../lib/env.mjs';
import { assertPerfOptIn, assertSafePerfDatabaseUrl, assertSafePerfRedisUrl } from '../lib/safety.mjs';
import { runDuplicateEventsCampaign } from './run-duplicate-events.mjs';
import { runExpirationBurstCampaign } from './run-expiration-burst.mjs';
import { runFlashSaleCampaign } from './run-flash-sale.mjs';
import { runK6Scenario } from './run-k6.mjs';
import { runSeed } from './seed.mjs';
import { stackCommand } from './stack.mjs';
import { verifyDatabaseInvariants, waitForBacklogDrain } from './verify-invariants.mjs';
import { verifyNormalRateLimitPolicy } from './verify-rate-limit.mjs';

const DEFAULT_VERIFIED_TOPOLOGY = {
  id: 'added-2a-2w',
  PERF_API_REPLICAS: '2',
  PERF_API_CPUS: '0.75',
  PERF_API_MEM: '512m',
  PERF_API_DB_POOL_MAX: '12',
  PERF_WORKER_REPLICAS: '2',
  PERF_WORKER_CPUS: '0.5',
  PERF_WORKER_MEM: '512m',
  PERF_WORKER_DB_POOL_MAX: '8',
  PERF_QUEUE_CONCURRENCY: '10',
  PERF_OUTBOX_RELAY_BATCH_SIZE: '100',
};

function parseArgs(argv) {
  const opts = {
    soakDuration: '15m',
    soakRate: '25',
    skipSoak: false,
    only: null,
    campaignId: `verify-${new Date().toISOString().replace(/[:.]/g, '-')}`,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--soak-duration' && argv[i + 1]) {
      opts.soakDuration = argv[i + 1];
      i += 1;
    } else if (arg === '--soak-rate' && argv[i + 1]) {
      opts.soakRate = argv[i + 1];
      i += 1;
    } else if (arg === '--skip-soak') {
      opts.skipSoak = true;
    } else if (arg === '--only' && argv[i + 1]) {
      opts.only = new Set(argv[i + 1].split(',').map((s) => s.trim()));
      i += 1;
    } else if (arg === '--campaign-id' && argv[i + 1]) {
      opts.campaignId = argv[i + 1];
      i += 1;
    }
  }
  return opts;
}

async function promInstant(expr, promUrl = 'http://127.0.0.1:9090') {
  try {
    const res = await fetch(
      `${promUrl}/api/v1/query?query=${encodeURIComponent(expr)}`,
      { headers: { connection: 'close' } },
    );
    if (!res.ok) return null;
    const data = await res.json();
    const result = data?.data?.result ?? [];
    if (result.length === 0) return null;
    const val = Number(result[0]?.value?.[1]);
    return Number.isFinite(val) ? val : null;
  } catch {
    return null;
  }
}

async function sampleSoakTelemetry(env) {
  assertSafePerfDatabaseUrl(env.PERF_DATABASE_URL);
  assertSafePerfRedisUrl(env.PERF_REDIS_URL);
  const { Pool, Redis } = await loadApiDependencies();
  const pool = new Pool({ connectionString: env.PERF_DATABASE_URL });
  const redis = new Redis(env.PERF_REDIS_URL, { maxRetriesPerRequest: 2, connectTimeout: 3000 });

  try {
    const dbRes = await pool.query(`
      SELECT
        pg_database_size(current_database())::bigint AS db_bytes,
        (SELECT count(*) FILTER (WHERE state IN ('pending', 'processing', 'dispatched'))::int FROM outbox_deliveries) AS outbox_due,
        (SELECT count(*) FILTER (WHERE state = 'dead_lettered')::int FROM outbox_deliveries) AS outbox_dlq,
        (SELECT count(*) FILTER (WHERE processing_status IN ('received','failed'))::int FROM payment_provider_events) AS provider_events_pending,
        (SELECT count(*)::int FROM pg_stat_activity WHERE datname = current_database() AND state = 'active' AND pid <> pg_backend_pid()) AS pg_active,
        (SELECT deadlocks::bigint FROM pg_stat_database WHERE datname = current_database()) AS deadlocks
    `);
    const memInfo = await redis.info('memory');
    const usedMatch = memInfo.match(/used_memory:(\d+)/);
    const qPrefix = env.PERF_QUEUE_PREFIX || 'orderflow_perf_q';
    const queues = ['commerce-events', 'checkout-processing', 'payment-processing'];
    const queueDepths = {};
    for (const q of queues) {
      const [waitLen, failedLen, delayedLen] = await Promise.all([
        redis.llen(`${qPrefix}:${q}:wait`),
        redis.zcard(`${qPrefix}:${q}:failed`),
        redis.zcard(`${qPrefix}:${q}:delayed`),
      ]);
      queueDepths[q] = { wait: waitLen, failed: failedLen, delayed: delayedLen };
    }

    const [
      apiRssMaxMiB,
      workerRssMaxMiB,
      apiHeapUsedMaxMiB,
      workerHeapUsedMaxMiB,
      apiEventLoopP99Ms,
      workerEventLoopP99Ms,
      apiPoolUsed,
      dbPendingRequests,
      k6HttpP95Ms,
    ] = await Promise.all([
      promInstant('max(process_memory_usage_bytes{job="orderflow/orderflow-api"}) / (1024 * 1024)'),
      promInstant('max(process_memory_usage_bytes{job="orderflow/orderflow-worker"}) / (1024 * 1024)'),
      promInstant('max by (instance) (sum by (instance) (v8js_memory_heap_used_bytes{job="orderflow/orderflow-api"})) / (1024 * 1024)'),
      promInstant('max by (instance) (sum by (instance) (v8js_memory_heap_used_bytes{job="orderflow/orderflow-worker"})) / (1024 * 1024)'),
      promInstant('max(nodejs_eventloop_delay_p99_seconds{job="orderflow/orderflow-api"}) * 1000'),
      promInstant('max(nodejs_eventloop_delay_p99_seconds{job="orderflow/orderflow-worker"}) * 1000'),
      promInstant('sum(db_client_connection_count{job="orderflow/orderflow-api",db_client_connection_state="used"})'),
      promInstant('sum(db_client_connection_pending_requests)'),
      promInstant('max(k6_http_req_duration_p95{scenario="mixed-commerce"})'),
    ]);

    return {
      capturedAt: new Date().toISOString(),
      dbBytes: Number(dbRes.rows[0].db_bytes),
      outboxDue: dbRes.rows[0].outbox_due,
      outboxDlq: dbRes.rows[0].outbox_dlq,
      providerEventsPending: dbRes.rows[0].provider_events_pending,
      pgActive: dbRes.rows[0].pg_active,
      deadlocks: Number(dbRes.rows[0].deadlocks),
      redisUsedMemoryBytes: usedMatch ? Number(usedMatch[1]) : null,
      queueDepths,
      prometheus: {
        apiRssMaxMiB,
        workerRssMaxMiB,
        apiHeapUsedMaxMiB,
        workerHeapUsedMaxMiB,
        apiEventLoopP99Ms,
        workerEventLoopP99Ms,
        apiPoolUsed,
        dbPendingRequests,
        k6HttpP95Ms,
      },
    };
  } finally {
    await redis.quit().catch(() => redis.disconnect());
    await pool.end();
  }
}

function compactRun(runId, res) {
  return {
    runId,
    rate: res.report.workload?.rate ?? null,
    workload: res.report.workload ?? null,
    passed: res.report.passed,
    acceptance: res.report.acceptance,
    exitCode: res.report.exitCode,
    throughput: res.report.k6Summary?.throughput ?? null,
    latencyMs: res.report.k6Summary?.latencyMs ?? null,
    outcomes: res.report.k6Summary?.outcomes ?? null,
    thresholdFailures: res.report.k6Summary?.thresholdFailures ?? [],
    spikePhases: res.report.k6Summary?.spikePhases ?? null,
    containerStats: res.report.containerStats?.perService ?? null,
    perContainerStats: res.report.containerStats?.perContainer ?? null,
    pgStatDelta: res.report.pgStatDelta ?? null,
    drainResult: res.report.drainResult ?? null,
    prometheusSummary: res.report.prometheusSummary ?? null,
    invariantsPassed: res.report.invariantCheck?.passed ?? null,
  };
}

async function runLoggedK6(opts) {
  try {
    const res = await runK6Scenario(opts);
    return {
      scenario: opts.scenario,
      rate: opts.rate ? Number(opts.rate) : null,
      ...compactRun(res.runId, res),
    };
  } catch (err) {
    const fallback = resolve(REPO_ROOT, `.perf-results/${opts.runId}/report.json`);
    const partial = existsSync(fallback) ? JSON.parse(readFileSync(fallback, 'utf8')) : null;
    return {
      scenario: opts.scenario,
      rate: opts.rate ? Number(opts.rate) : null,
      runId: opts.runId,
      ...(partial ? compactRun(opts.runId, { report: partial }) : {}),
      passed: false,
      error: err.message,
    };
  }
}

export async function runVerificationCampaign(options = {}) {
  const baseEnvOverrides = {
    ...DEFAULT_VERIFIED_TOPOLOGY,
    ...options.envOverrides,
    ORDERFLOW_PERF_ALLOW_DESTRUCTIVE: 'true',
  };
  const env = loadPerfEnv(baseEnvOverrides);
  assertPerfOptIn(env, { destructive: true });

  const resultsDir = resolve(REPO_ROOT, '.perf-results');
  mkdirSync(resultsDir, { recursive: true });
  const summaryPath = resolve(resultsDir, 'verification-campaign-summary.json');

  const groups = ['smoke','sustainable','stress','spike','soak','correctness'];
  if (options.only && (![...options.only].some(name => name !== 'soak' || !options.skipSoak) ||
    [...options.only].some(name => !groups.includes(name)))) throw new Error('Invalid verification selection');
  const summary = {
    selected: groups.filter(name => (!options.only || options.only.has(name)) && (name !== 'soak' || !options.skipSoak)),
    campaignId: options.campaignId,
    startedAt: new Date().toISOString(),
    topology: DEFAULT_VERIFIED_TOPOLOGY,
    observability: env.PERF_OBSERVABILITY === 'true',
    failureReason: null,
    smoke: null,
    rateLimit: null,
    sustainable: [],
    stressBreakpoint: [],
    spike: null,
    soak: null,
    correctness: {},
  };
  const persist = () => writeFileSync(summaryPath, JSON.stringify(summary, null, 2));
  const shouldRun = (name) => !options.only || options.only.has(name);

  try {
    // Ensure stack runs with the verified 2 API + 2 Worker topology
    await stackCommand('down', [], baseEnvOverrides);
    await stackCommand('up', [], baseEnvOverrides);

  if (shouldRun('smoke')) {
    console.log('\n=== Step 1: Smoke + Normal Rate-Limit Policy Verification ===');
    await runSeed({ dataset: 'smoke', envOverrides: baseEnvOverrides });
    summary.smoke = await runLoggedK6({
      scenario: 'smoke',
      dataset: 'smoke',
      runId: `${options.campaignId}__smoke`,
      vus: '2',
      iterations: '4',
      drainBacklog: true,
      verifyInvariants: true,
      envOverrides: baseEnvOverrides,
    });
    const rl = await verifyNormalRateLimitPolicy({ envOverrides: baseEnvOverrides });
    summary.rateLimit = compactRun(rl.runId, rl);
    persist();
  }

  if (shouldRun('sustainable')) {
    console.log('\n=== Step 2: Sustainable Load Verification (3 comparable runs) ===');
    await runSeed({ dataset: 'standard', envOverrides: baseEnvOverrides });
    for (let r = 1; r <= 3; r += 1) {
      summary.sustainable.push(
        await runLoggedK6({
          scenario: 'public-browse',
          dataset: 'standard',
          runId: `${options.campaignId}__sustainable-browse-150-r${r}`,
          rate: '150',
          warmupDuration: '10s',
          measureDuration: '30s',
          preAllocatedVUs: '35',
          maxVUs: '120',
          resetPgStats: true,
          envOverrides: baseEnvOverrides,
        }),
      );
      persist();
    }
    for (let r = 1; r <= 3; r += 1) {
      summary.sustainable.push(
        await runLoggedK6({
          scenario: 'mixed-commerce',
          dataset: 'standard',
          runId: `${options.campaignId}__sustainable-mixed-40-r${r}`,
          rate: '40',
          warmupDuration: '10s',
          measureDuration: '30s',
          preAllocatedVUs: '45',
          maxVUs: '150',
          drainBacklog: true,
          drainTimeoutMs: 60_000,
          verifyInvariants: true,
          resetPgStats: true,
          envOverrides: baseEnvOverrides,
        }),
      );
      persist();
    }
  }

  if (shouldRun('stress')) {
    console.log('\n=== Step 3: Stress & Breakpoint Exploration ===');
    await runSeed({ dataset: 'standard', envOverrides: baseEnvOverrides });
    const stressCases = [
      { scenario: 'public-browse', rate: '250', preVUs: '60', maxVUs: '200', write: false },
      { scenario: 'public-browse', rate: '350', preVUs: '80', maxVUs: '260', write: false },
      { scenario: 'mixed-commerce', rate: '80', preVUs: '80', maxVUs: '240', write: true },
      { scenario: 'mixed-commerce', rate: '110', preVUs: '100', maxVUs: '280', write: true },
      { scenario: 'single-store-checkout', rate: '20', preVUs: '30', maxVUs: '120', write: true },
      { scenario: 'single-store-checkout', rate: '35', preVUs: '50', maxVUs: '160', write: true },
    ];
    for (const s of stressCases) {
      summary.stressBreakpoint.push(
        await runLoggedK6({
          scenario: s.scenario,
          dataset: 'standard',
          runId: `${options.campaignId}__stress-${s.scenario}-${s.rate}`,
          rate: s.rate,
          warmupDuration: '10s',
          measureDuration: '25s',
          preAllocatedVUs: s.preVUs,
          maxVUs: s.maxVUs,
          drainBacklog: s.write,
          drainTimeoutMs: 60_000,
          verifyInvariants: s.write,
          exploratoryOverload: true,
          resetPgStats: true,
          envOverrides: baseEnvOverrides,
        }),
      );
      persist();
    }
  }

  if (shouldRun('spike')) {
    console.log('\n=== Step 4: Spike Test (15/s -> 90/s -> 15/s) ===');
    await runSeed({ dataset: 'standard', envOverrides: baseEnvOverrides });
    summary.spike = await runLoggedK6({
      scenario: 'spike-commerce',
      dataset: 'standard',
      runId: `${options.campaignId}__spike-commerce`,
      rate: '15',
      preAllocatedVUs: '40',
      maxVUs: '200',
      extraEnv: { PERF_SPIKE_RATE: '90' },
      drainBacklog: true,
      drainTimeoutMs: 60_000,
      verifyInvariants: true,
      exploratoryOverload: true,
      resetPgStats: true,
      envOverrides: baseEnvOverrides,
    });
    persist();
  }

  if (!options.skipSoak && shouldRun('soak')) {
    console.log(`\n=== Step 5: Endurance Soak Test (${options.soakDuration} @ ${options.soakRate}/s mixed-commerce) ===`);
    await runSeed({ dataset: 'standard', envOverrides: baseEnvOverrides });
    const soakSamples = [];
    const preSample = await sampleSoakTelemetry(env);
    soakSamples.push(preSample);

    let sampling = true;
    const samplerTimer = setInterval(() => {
      if (!sampling) return;
      void sampleSoakTelemetry(env)
        .then((s) => soakSamples.push(s))
        .catch(() => {});
    }, 60_000);
    samplerTimer.unref?.();

    let soakRun;
    try {
      soakRun = await runLoggedK6({
        scenario: 'mixed-commerce',
        dataset: 'standard',
        runId: `${options.campaignId}__soak-${options.soakDuration}`,
        rate: options.soakRate,
        warmupDuration: '30s',
        measureDuration: options.soakDuration,
        preAllocatedVUs: '35',
        maxVUs: '120',
        drainBacklog: false,
        verifyInvariants: false,
        resetPgStats: true,
        envOverrides: baseEnvOverrides,
      });
    } finally {
      sampling = false;
      clearInterval(samplerTimer);
    }

    const drainResult = await waitForBacklogDrain({ timeoutMs: 90_000, envOverrides: baseEnvOverrides });
    const postSample = await sampleSoakTelemetry(env);
    soakSamples.push(postSample);
    const invariants = await verifyDatabaseInvariants({ envOverrides: baseEnvOverrides, allowFailure: true });

    summary.soak = {
      duration: options.soakDuration,
      rate: Number(options.soakRate),
      k6: soakRun,
      drainResult,
      invariantsPassed: invariants.passed,
      invariantsFailures: invariants.failures,
      samples: soakSamples,
    };
    persist();
  }

  if (shouldRun('correctness')) {
    console.log('\n=== Step 6: Final Flash-Sale, Idempotency, Multi-Store & Lifecycle Verification ===');
    const flash = await runFlashSaleCampaign({
      runId: `${options.campaignId}__flash-sale`,
      envOverrides: baseEnvOverrides,
    });
    summary.correctness.flashSale = flash.flashReport;
    persist();

    await runSeed({ dataset: 'standard', envOverrides: baseEnvOverrides });
    summary.correctness.idempotencyReplay = await runLoggedK6({
      scenario: 'idempotency-replay',
      dataset: 'standard',
      runId: `${options.campaignId}__idempotency-replay`,
      drainBacklog: true,
      drainTimeoutMs: 60_000,
      verifyInvariants: true,
      resetPgStats: true,
      envOverrides: baseEnvOverrides,
    });
    persist();

    summary.correctness.multiStoreCheckout = await runLoggedK6({
      scenario: 'multi-store-checkout',
      dataset: 'standard',
      runId: `${options.campaignId}__multi-store-checkout`,
      rate: '10',
      warmupDuration: '10s',
      measureDuration: '30s',
      preAllocatedVUs: '20',
      maxVUs: '80',
      drainBacklog: true,
      drainTimeoutMs: 60_000,
      verifyInvariants: true,
      resetPgStats: true,
      envOverrides: baseEnvOverrides,
    });
    persist();

    summary.correctness.fullPurchase = await runLoggedK6({
      scenario: 'full-purchase',
      dataset: 'standard',
      runId: `${options.campaignId}__full-purchase`,
      rate: '8',
      warmupDuration: '10s',
      measureDuration: '30s',
      preAllocatedVUs: '45',
      maxVUs: '120',
      drainBacklog: true,
      drainTimeoutMs: 60_000,
      verifyInvariants: true,
      resetPgStats: true,
      envOverrides: baseEnvOverrides,
    });
    persist();

    const dup = await runDuplicateEventsCampaign({
      runId: `${options.campaignId}__duplicate-provider-events`,
      envOverrides: baseEnvOverrides,
    });
    summary.correctness.duplicateEvents = dup.dupReport;
    persist();

    try {
      const exp = await runExpirationBurstCampaign({
        runId: `${options.campaignId}__checkout-expiration-burst`,
        envOverrides: baseEnvOverrides,
      });
      summary.correctness.expirationBurst = exp.expReport;
    } catch (err) {
      if (err?.expReport) {
        summary.correctness.expirationBurst = err.expReport;
      }
      throw err;
    } finally {
      persist();
    }
  }
  } catch (err) {
    summary.failureReason = err instanceof Error ? err.message : String(err);
    throw err;
  } finally {
    summary.acceptance = evaluateCampaign(summary, options);
    summary.finishedAt = new Date().toISOString();
    persist();
    console.log(`\nVerification campaign summary written to ${summaryPath}`);
  }
  requireAcceptance(summary.acceptance);
  return { summaryPath, summary };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  await runVerificationCampaign(args);
}

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPerfEnv, REPO_ROOT } from '../lib/env.mjs';
import { assertPerfOptIn } from '../lib/safety.mjs';
import { runDuplicateEventsCampaign } from './run-duplicate-events.mjs';
import { runExpirationBurstCampaign } from './run-expiration-burst.mjs';
import { runFlashSaleCampaign } from './run-flash-sale.mjs';
import { runK6Scenario } from './run-k6.mjs';
import { runSeed } from './seed.mjs';

function parseArgs(argv) {
  const opts = {
    only: null,
    campaignId: `baseline-${new Date().toISOString().replace(/[:.]/g, '-')}`,
  };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--only' && argv[i + 1]) {
      opts.only = new Set(argv[i + 1].split(',').map((s) => s.trim()));
      i += 1;
    } else if (argv[i] === '--campaign-id' && argv[i + 1]) {
      opts.campaignId = argv[i + 1];
      i += 1;
    }
  }
  return opts;
}

const THROUGHPUT_RUNS = [
  // 1. Public browse (key baseline profile: 3x at 50 & 100 req/s)
  { key: 'public-browse-25-r1', scenario: 'public-browse', rate: 25, warmup: '10s', duration: '25s', preVUs: 10, maxVUs: 40 },
  { key: 'public-browse-50-r1', scenario: 'public-browse', rate: 50, warmup: '10s', duration: '30s', preVUs: 15, maxVUs: 60 },
  { key: 'public-browse-50-r2', scenario: 'public-browse', rate: 50, warmup: '10s', duration: '30s', preVUs: 15, maxVUs: 60 },
  { key: 'public-browse-50-r3', scenario: 'public-browse', rate: 50, warmup: '10s', duration: '30s', preVUs: 15, maxVUs: 60 },
  { key: 'public-browse-100-r1', scenario: 'public-browse', rate: 100, warmup: '10s', duration: '30s', preVUs: 25, maxVUs: 100 },
  { key: 'public-browse-100-r2', scenario: 'public-browse', rate: 100, warmup: '10s', duration: '30s', preVUs: 25, maxVUs: 100 },
  { key: 'public-browse-100-r3', scenario: 'public-browse', rate: 100, warmup: '10s', duration: '30s', preVUs: 25, maxVUs: 100 },
  { key: 'public-browse-200-r1', scenario: 'public-browse', rate: 200, warmup: '10s', duration: '25s', preVUs: 40, maxVUs: 150 },

  // 2. Catalog search & pagination
  { key: 'catalog-search-25-r1', scenario: 'catalog-search', rate: 25, warmup: '10s', duration: '25s', preVUs: 15, maxVUs: 60 },
  { key: 'catalog-search-50-r1', scenario: 'catalog-search', rate: 50, warmup: '10s', duration: '25s', preVUs: 25, maxVUs: 100 },

  // 3. Authenticated customer & merchant reads
  { key: 'authenticated-reads-25-r1', scenario: 'authenticated-reads', rate: 25, warmup: '10s', duration: '25s', preVUs: 20, maxVUs: 80 },
  { key: 'authenticated-reads-50-r1', scenario: 'authenticated-reads', rate: 50, warmup: '10s', duration: '25s', preVUs: 30, maxVUs: 120 },

  // 4. Cart updates & checkout quotes
  { key: 'cart-and-quote-10-r1', scenario: 'cart-and-quote', rate: 10, warmup: '10s', duration: '25s', preVUs: 15, maxVUs: 60 },
  { key: 'cart-and-quote-25-r1', scenario: 'cart-and-quote', rate: 25, warmup: '10s', duration: '25s', preVUs: 25, maxVUs: 100 },

  // 5. Single-store checkout (key baseline profile: 3x at 5 & 10 iter/s)
  { key: 'single-store-checkout-2-r1', scenario: 'single-store-checkout', rate: 2, warmup: '10s', duration: '25s', preVUs: 6, maxVUs: 20, write: true, reseedBefore: true },
  { key: 'single-store-checkout-5-r1', scenario: 'single-store-checkout', rate: 5, warmup: '10s', duration: '30s', preVUs: 10, maxVUs: 40, write: true },
  { key: 'single-store-checkout-5-r2', scenario: 'single-store-checkout', rate: 5, warmup: '10s', duration: '30s', preVUs: 10, maxVUs: 40, write: true },
  { key: 'single-store-checkout-5-r3', scenario: 'single-store-checkout', rate: 5, warmup: '10s', duration: '30s', preVUs: 10, maxVUs: 40, write: true },
  { key: 'single-store-checkout-10-r1', scenario: 'single-store-checkout', rate: 10, warmup: '10s', duration: '30s', preVUs: 20, maxVUs: 80, write: true },
  { key: 'single-store-checkout-10-r2', scenario: 'single-store-checkout', rate: 10, warmup: '10s', duration: '30s', preVUs: 20, maxVUs: 80, write: true },
  { key: 'single-store-checkout-10-r3', scenario: 'single-store-checkout', rate: 10, warmup: '10s', duration: '30s', preVUs: 20, maxVUs: 80, write: true },
  { key: 'single-store-checkout-20-r1', scenario: 'single-store-checkout', rate: 20, warmup: '10s', duration: '25s', preVUs: 30, maxVUs: 120, write: true },

  // 6. Multi-store checkout
  { key: 'multi-store-checkout-5-r1', scenario: 'multi-store-checkout', rate: 5, warmup: '10s', duration: '25s', preVUs: 10, maxVUs: 40, write: true },
  { key: 'multi-store-checkout-10-r1', scenario: 'multi-store-checkout', rate: 10, warmup: '10s', duration: '25s', preVUs: 20, maxVUs: 80, write: true },

  // 7. Full purchase (checkout + payment + simulator capture + worker confirm)
  { key: 'full-purchase-2-r1', scenario: 'full-purchase', rate: 2, warmup: '10s', duration: '25s', preVUs: 25, maxVUs: 60, write: true },
  { key: 'full-purchase-5-r1', scenario: 'full-purchase', rate: 5, warmup: '10s', duration: '25s', preVUs: 45, maxVUs: 120, write: true },

  // 8. Mixed commerce (key baseline profile: 3x at 30 iter/s)
  { key: 'mixed-commerce-15-r1', scenario: 'mixed-commerce', rate: 15, warmup: '10s', duration: '25s', preVUs: 20, maxVUs: 80, write: true, reseedBefore: true },
  { key: 'mixed-commerce-30-r1', scenario: 'mixed-commerce', rate: 30, warmup: '10s', duration: '30s', preVUs: 35, maxVUs: 140, write: true },
  { key: 'mixed-commerce-30-r2', scenario: 'mixed-commerce', rate: 30, warmup: '10s', duration: '30s', preVUs: 35, maxVUs: 140, write: true },
  { key: 'mixed-commerce-30-r3', scenario: 'mixed-commerce', rate: 30, warmup: '10s', duration: '30s', preVUs: 35, maxVUs: 140, write: true },
  { key: 'mixed-commerce-50-r1', scenario: 'mixed-commerce', rate: 50, warmup: '10s', duration: '25s', preVUs: 50, maxVUs: 180, write: true },

  // 9. Concurrent idempotency replays
  { key: 'idempotency-replay-r1', scenario: 'idempotency-replay', rate: 0, write: true, reseedBefore: true },
];

function compactRunResult(runId, res) {
  return {
    runId,
    passed: res.report.passed,
    acceptance: res.report.acceptance,
    exitCode: res.report.exitCode,
    throughput: res.report.k6Summary?.throughput ?? null,
    latencyMs: res.report.k6Summary?.latencyMs ?? null,
    outcomes: res.report.k6Summary?.outcomes ?? null,
    thresholdFailures: res.report.k6Summary?.thresholdFailures ?? [],
    containerStats: res.report.containerStats?.perService ?? null,
    pgStatDelta: res.report.pgStatDelta ?? null,
    topStatements: res.report.postDbSnapshot?.topStatements ?? [],
    prometheusSummary: res.report.prometheusSummary ?? null,
    invariantsPassed: res.report.invariantCheck?.passed ?? null,
    invariantBacklog: res.report.invariantCheck?.backlog ?? null,
  };
}

export async function runBaselineCampaign(options = {}) {
  const env = loadPerfEnv({
    ...options.envOverrides,
    ORDERFLOW_PERF_ALLOW_DESTRUCTIVE: 'true',
  });
  assertPerfOptIn(env, { destructive: true });

  const campaignDir = resolve(REPO_ROOT, `.perf-results/${options.campaignId}`);
  mkdirSync(campaignDir, { recursive: true });
  const summaryPath = resolve(campaignDir, 'campaign-summary.json');

  const existing = existsSync(summaryPath)
    ? JSON.parse(readFileSync(summaryPath, 'utf8'))
    : null;

  const results = existing ?? {
    campaignId: options.campaignId,
    startedAt: new Date().toISOString(),
    runtimeImage: env.PERF_RUNTIME_IMAGE,
    observability: env.PERF_OBSERVABILITY === 'true',
    throughputRuns: [],
    flashSale: null,
    duplicateEvents: null,
    expirationBurst: null,
  };

  const persist = () => {
    writeFileSync(summaryPath, JSON.stringify(results, null, 2));
  };

  const shouldRun = (name) => !options.only || options.only.has(name);

  const upsertThroughputRun = (entry) => {
    const idx = results.throughputRuns.findIndex((item) => item.key === entry.key);
    if (idx >= 0) {
      results.throughputRuns[idx] = entry;
    } else {
      results.throughputRuns.push(entry);
    }
  };

  if (!options.only || THROUGHPUT_RUNS.some((r) => shouldRun(r.key) || shouldRun(r.scenario))) {
    console.log('Seeding standard dataset for baseline campaign...');
    await runSeed({
      dataset: 'standard',
      envOverrides: {
        ...options.envOverrides,
        ORDERFLOW_PERF_ALLOW_DESTRUCTIVE: 'true',
      },
    });
    let seededFresh = true;

    for (const run of THROUGHPUT_RUNS) {
      if (!shouldRun(run.key) && !shouldRun(run.scenario)) continue;
      if (run.reseedBefore && !seededFresh) {
        console.log(`Re-seeding standard dataset before ${run.key}...`);
        await runSeed({
          dataset: 'standard',
          envOverrides: {
            ...options.envOverrides,
            ORDERFLOW_PERF_ALLOW_DESTRUCTIVE: 'true',
          },
        });
      }
      seededFresh = false;
      const runId = `${options.campaignId}__${run.key}`;
      console.log(`\n>>> Running ${run.key} (scenario=${run.scenario}, rate=${run.rate}) <<<`);
      try {
        const res = await runK6Scenario({
          scenario: run.scenario,
          dataset: 'standard',
          runId,
          rate: run.rate ? String(run.rate) : undefined,
          warmupDuration: run.warmup,
          measureDuration: run.duration,
          preAllocatedVUs: run.preVUs ? String(run.preVUs) : undefined,
          maxVUs: run.maxVUs ? String(run.maxVUs) : undefined,
          drainBacklog: Boolean(run.write),
          drainTimeoutMs: 60_000,
          verifyInvariants: Boolean(run.write),
          resetPgStats: true,
          envOverrides: options.envOverrides,
        });
        upsertThroughputRun({
          key: run.key,
          scenario: run.scenario,
          targetRate: run.rate,
          ...compactRunResult(runId, res),
        });
      } catch (err) {
        // Record failures or SLO misses transparently without halting the campaign.
        console.error(`Run ${run.key} recorded failure: ${err.message}`);
        const fallbackPath = resolve(REPO_ROOT, `.perf-results/${runId}/report.json`);
        const partial = existsSync(fallbackPath)
          ? JSON.parse(readFileSync(fallbackPath, 'utf8'))
          : null;
        upsertThroughputRun({
          key: run.key,
          scenario: run.scenario,
          targetRate: run.rate,
          runId,
          ...(partial ? compactRunResult(runId, { report: partial }) : {}),
          passed: false,
          error: err.message,
        });
      }
      persist();
    }
  }

  if (shouldRun('flash-sale')) {
    console.log('\n>>> Running flash-sale <<<');
    try {
      const flash = await runFlashSaleCampaign({
        runId: `${options.campaignId}__flash-sale`,
        envOverrides: options.envOverrides,
      });
      results.flashSale = flash.flashReport;
    } catch (err) {
      console.error(`Flash-sale failed: ${err.message}`);
      results.flashSale = { passed: false, error: err.message };
    }
    persist();
  }

  if (shouldRun('duplicate-provider-events')) {
    console.log('\n>>> Running duplicate-provider-events <<<');
    try {
      const dup = await runDuplicateEventsCampaign({
        runId: `${options.campaignId}__duplicate-provider-events`,
        envOverrides: options.envOverrides,
      });
      results.duplicateEvents = dup.dupReport;
    } catch (err) {
      console.error(`Duplicate-provider-events failed: ${err.message}`);
      results.duplicateEvents = { passed: false, error: err.message };
    }
    persist();
  }

  if (shouldRun('checkout-expiration-burst')) {
    console.log('\n>>> Running checkout-expiration-burst <<<');
    try {
      const exp = await runExpirationBurstCampaign({
        runId: `${options.campaignId}__checkout-expiration-burst`,
        envOverrides: options.envOverrides,
      });
      results.expirationBurst = exp.expReport;
    } catch (err) {
      console.error(`Checkout-expiration-burst failed: ${err.message}`);
      results.expirationBurst = { passed: false, error: err.message };
    }
    persist();
  }

  const required = THROUGHPUT_RUNS.filter(r => shouldRun(r.key) || shouldRun(r.scenario));
  const failures = required.filter(r => !results.throughputRuns.some(item => item.key === r.key && item.passed)).map(r => r.key);
  const checks = {'flash-sale': results.flashSale, 'duplicate-provider-events': results.duplicateEvents, 'checkout-expiration-burst': results.expirationBurst};
  for (const [name, result] of Object.entries(checks)) {
    if (shouldRun(name) && (!result || result.passed === false)) failures.push(name);
  }
  if (options.only && [...options.only].some(name => !Object.hasOwn(checks, name) && !required.some(r => r.key === name || r.scenario === name))) failures.push('unknown workload');
  results.acceptance = { passed: failures.length === 0, failures };
  results.finishedAt = new Date().toISOString();
  persist();
  console.log(`\nBaseline campaign summary written to ${summaryPath}`);
  if (failures.length) throw new Error('Baseline failed: ' + failures.join(', '));
  return { campaignDir, summaryPath, results };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  await runBaselineCampaign(args);
}

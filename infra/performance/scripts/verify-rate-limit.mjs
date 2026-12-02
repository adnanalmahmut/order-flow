import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadPerfEnv, REPO_ROOT } from '../lib/env.mjs';
import { assertPerfOptIn } from '../lib/safety.mjs';
import { runK6Scenario } from './run-k6.mjs';
import { runSeed } from './seed.mjs';
import { getComposeArgs, waitForPerfStackReady } from './stack.mjs';

function recreateApiWithEnv(env) {
  const args = [
    ...getComposeArgs(env),
    'up',
    '-d',
    '--force-recreate',
    '--wait',
    'perf-api',
    'perf-lb',
  ];
  const res = spawnSync('docker', args, {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    stdio: 'inherit',
  });
  if (res.status !== 0) {
    throw new Error(`Failed to recreate perf-api with rate-limit profile (exit ${res.status})`);
  }
  spawnSync(
    'docker',
    [...getComposeArgs(env), 'exec', '-T', 'perf-lb', 'nginx', '-s', 'reload'],
    { cwd: REPO_ROOT, env: { ...process.env, ...env }, stdio: 'inherit' },
  );
}

export async function verifyNormalRateLimitPolicy(options = {}) {
  const baseEnv = loadPerfEnv(options.envOverrides);
  assertPerfOptIn(baseEnv);

  const normalOverrides = {
    ...options.envOverrides,
    PERF_RATE_LIMIT_PROFILE: 'normal',
    PERF_THROTTLE_TTL_MS: '60000',
    PERF_THROTTLE_LIMIT: '100',
    PERF_AUTH_RATE_LIMIT_ENABLED: 'true',
  };
  const normalEnv = loadPerfEnv(normalOverrides);

  try {
    console.log('Applying normal rate-limit profile (THROTTLE_LIMIT=100/60000ms)...');
    recreateApiWithEnv(normalEnv);
    await waitForPerfStackReady(normalEnv);

    await runSeed({
      dataset: 'smoke',
      envOverrides: {
        ...normalOverrides,
        ORDERFLOW_PERF_ALLOW_DESTRUCTIVE: 'true',
      },
    });

    const result = await runK6Scenario({
      scenario: 'rate-limit-policy',
      dataset: 'smoke',
      envOverrides: normalOverrides,
    });

    return result;
  } finally {
    console.log(
      `Restoring configured rate-limit profile (${baseEnv.PERF_RATE_LIMIT_PROFILE}, THROTTLE_LIMIT=${baseEnv.PERF_THROTTLE_LIMIT})...`,
    );
    recreateApiWithEnv(baseEnv);
    await waitForPerfStackReady(baseEnv);
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const { runId, runDir, report } = await verifyNormalRateLimitPolicy();
  console.log(
    JSON.stringify({
      event: 'perf_rate_limit_verified',
      runId,
      runDir,
      outcomes: report.k6Summary?.outcomes,
    }),
  );
}

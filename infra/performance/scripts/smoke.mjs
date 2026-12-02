import { fileURLToPath } from 'node:url';
import { loadPerfEnv } from '../lib/env.mjs';
import { assertPerfOptIn } from '../lib/safety.mjs';
import { runK6Scenario } from './run-k6.mjs';
import { runSeed } from './seed.mjs';

export async function runSmokeSuite() {
  const env = loadPerfEnv({ ORDERFLOW_PERF_ALLOW_DESTRUCTIVE: 'true' });
  assertPerfOptIn(env, { destructive: true });

  await runSeed({
    dataset: 'smoke',
    envOverrides: { ORDERFLOW_PERF_ALLOW_DESTRUCTIVE: 'true' },
  });

  return runK6Scenario({
    scenario: 'smoke',
    dataset: 'smoke',
    vus: '2',
    iterations: '2',
  });
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const { runId, runDir, report } = await runSmokeSuite();
  console.log(
    JSON.stringify({
      event: 'perf_smoke_passed',
      runId,
      runDir,
      throughput: report.k6Summary?.throughput,
      outcomes: report.k6Summary?.outcomes,
    }),
  );
}

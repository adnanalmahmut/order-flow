import { fileURLToPath } from 'node:url';
import { runSmokeWorkerRestart } from '../experiments/smoke-worker-restart.mjs';

export async function runChaosSmoke(options = {}) {
  return runSmokeWorkerRestart(options);
}

const isMain =
  process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const { runId, runDir, report } = await runChaosSmoke();
  console.log(
    JSON.stringify(
      {
        event: 'chaos_smoke_passed',
        experimentId: report.experimentId,
        runId,
        runDir,
        passed: report.passed,
        durationsMs: report.durationsMs,
        maxObservedBacklog: report.backlog.maxObservedBacklog,
        lostOrDuplicateEffects: report.businessEffects.lostOrDuplicateEffects,
      },
      null,
      2,
    ),
  );
}

import { execFileSync, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPerfEnvFilePath, loadPerfEnv, REPO_ROOT } from '../lib/env.mjs';
import {
  acquireOperationLock,
  assertPerfOptIn,
  verifyLiveSimulatorIdentity,
} from '../lib/safety.mjs';
import { buildPerfRuntime } from './build-runtime.mjs';

const COMPOSE_FILE = resolve(
  REPO_ROOT,
  'infra/compose/compose.performance.yaml',
);
const COMPOSE_RELIABILITY_FILE = resolve(
  REPO_ROOT,
  'infra/compose/compose.reliability.yaml',
);
const COMPOSE_OBS_FILE = resolve(
  REPO_ROOT,
  'infra/compose/compose.performance.observability.yaml',
);

export function getComposeArgs(env) {
  const args = [
    'compose',
    '--env-file',
    getPerfEnvFilePath(),
    '-f',
    COMPOSE_FILE,
  ];
  if (env.PERF_RELIABILITY === 'true') {
    args.push('-f', COMPOSE_RELIABILITY_FILE);
  }
  if (env.PERF_OBSERVABILITY === 'true') {
    args.push('-f', COMPOSE_OBS_FILE);
  }
  return args;
}

function runCompose(env, extraArgs, options = {}) {
  const args = [...getComposeArgs(env), ...extraArgs];
  const result = spawnSync('docker', args, {
    cwd: REPO_ROOT,
    env: { ...process.env, ...env },
    stdio: options.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    const detail = options.capture ? `\n${result.stderr || result.stdout}` : '';
    throw new Error(
      `docker ${args.join(' ')} failed (exit ${result.status})${detail}`,
    );
  }
  return result;
}

function imageExists(imageTag) {
  const check = spawnSync('docker', ['image', 'inspect', imageTag], {
    stdio: 'ignore',
  });
  return check.status === 0;
}

async function waitUntil(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      if (await fn()) return;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 1_000));
  }
  throw new Error(
    `Timed out waiting for ${label} within ${timeoutMs}ms${lastErr ? `: ${lastErr.message}` : ''}`,
  );
}

export async function waitForPerfStackReady(env) {
  await waitUntil(
    async () => {
      const res = await fetch(`${env.PERF_BASE_URL}/api/health/ready`);
      return res.ok;
    },
    60_000,
    'perf-lb /api/health/ready',
  );

  await verifyLiveSimulatorIdentity(
    env.PERF_SIMULATOR_URL,
    env.PERF_SIMULATOR_IDENTITY,
    env.PERF_PAYMENTS_SIMULATED_SCOPE,
  );

  const expectedWorkers = Math.max(1, Number(env.PERF_WORKER_REPLICAS || 1));
  await waitUntil(
    async () => {
      const psOut = execFileSync(
        'docker',
        [...getComposeArgs(env), 'ps', '-q', 'perf-worker'],
        { cwd: REPO_ROOT, env: { ...process.env, ...env }, encoding: 'utf8' },
      )
        .trim()
        .split(/\r?\n/)
        .filter(Boolean);
      if (psOut.length < expectedWorkers) return false;
      for (const containerId of psOut) {
        const running = execFileSync(
          'docker',
          ['inspect', '--format', '{{.State.Running}}:{{.State.Restarting}}', containerId],
          { encoding: 'utf8' },
        ).trim();
        if (running !== 'true:false') return false;
      }
      execFileSync(
        'docker',
        ['exec', psOut[0], 'node', 'dist/messaging.cli.js', 'worker:status'],
        { stdio: 'ignore' },
      );
      return true;
    },
    60_000,
    'perf-worker running and DB-ready',
  );
}

export async function stackCommand(
  command,
  extraArgs = [],
  envOverrides = {},
  options = {},
) {
  const env = loadPerfEnv(envOverrides);

  switch (command) {
    case 'config': {
      runCompose(env, ['config', '--quiet']);
      return;
    }
    case 'up': {
      assertPerfOptIn(env);
      if (!imageExists(env.PERF_RUNTIME_IMAGE)) {
        console.log(
          `Runtime image ${env.PERF_RUNTIME_IMAGE} not found locally; building...`,
        );
        buildPerfRuntime({ tag: env.PERF_RUNTIME_IMAGE });
      }
      runCompose(env, ['up', '-d', '--wait', ...extraArgs]);
      runCompose(env, ['exec', '-T', 'perf-lb', 'nginx', '-s', 'reload']);
      await waitForPerfStackReady(env);
      console.log(
        JSON.stringify({
          event: 'perf_stack_ready',
          baseUrl: env.PERF_BASE_URL,
          simulatorUrl: env.PERF_SIMULATOR_URL,
          image: env.PERF_RUNTIME_IMAGE,
          apiReplicas: Number(env.PERF_API_REPLICAS || 1),
          workerReplicas: Number(env.PERF_WORKER_REPLICAS || 1),
          rateLimitProfile: env.PERF_RATE_LIMIT_PROFILE,
        }),
      );
      return;
    }
    case 'down': {
      runCompose(env, ['down', '--remove-orphans', ...extraArgs]);
      return;
    }
    case 'clean': {
      assertPerfOptIn(env);
      const lock = acquireOperationLock(
        resolve(REPO_ROOT, '.perf-results'),
        'stack-clean',
        { operation: 'stack_clean', lockToken: options.lockToken },
      );
      try {
        runCompose(env, ['down', '-v', '--remove-orphans', ...extraArgs]);
      } finally {
        lock.release();
      }
      return;
    }
    case 'ps': {
      runCompose(env, ['ps', ...extraArgs]);
      return;
    }
    case 'logs': {
      runCompose(env, ['logs', '-f', ...extraArgs]);
      return;
    }
    default:
      throw new Error(
        `Unknown stack command "${command}". Expected one of: up, down, clean, ps, logs, config`,
      );
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const [command, ...rest] = process.argv.slice(2);
  await stackCommand(command ?? 'ps', rest);
}

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(here, '../../..');
export const PERF_ENV_PATH = resolve(REPO_ROOT, 'infra/compose/.env.performance');
export const PERF_ENV_EXAMPLE_PATH = resolve(
  REPO_ROOT,
  'infra/compose/.env.performance.example',
);

export function parseEnvFile(content) {
  const result = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

export function getPerfEnvFilePath() {
  return existsSync(PERF_ENV_PATH) ? PERF_ENV_PATH : PERF_ENV_EXAMPLE_PATH;
}

export function loadPerfEnv(overrides = {}) {
  const exampleVars = parseEnvFile(readFileSync(PERF_ENV_EXAMPLE_PATH, 'utf8'));
  const localVars = existsSync(PERF_ENV_PATH)
    ? parseEnvFile(readFileSync(PERF_ENV_PATH, 'utf8'))
    : {};

  const merged = {
    ...exampleVars,
    ...localVars,
    ...process.env,
    ...overrides,
  };

  const pgUser = merged.PERF_POSTGRES_USER || 'perf_user';
  const pgPass = merged.PERF_POSTGRES_PASSWORD || 'perf_local_only_password';
  const pgPort = merged.PERF_POSTGRES_PORT || '55432';
  const pgDb = merged.PERF_POSTGRES_DB || 'order_flow_perf';

  const redisPass = merged.PERF_REDIS_PASSWORD || 'perf-local-only-redis-password';
  const redisPort = merged.PERF_REDIS_PORT || '56379';
  const queueRedisPort = merged.PERF_QUEUE_REDIS_PORT || '56380';

  const lbPort = merged.PERF_LB_PORT || '4100';
  const simPort = merged.PERF_SIMULATOR_PORT || '4195';

  const defaultRedisUrl = `redis://:${encodeURIComponent(redisPass)}@127.0.0.1:${redisPort}`;
  const defaultQueueRedisUrl =
    merged.PERF_RELIABILITY === 'true'
      ? `redis://:${encodeURIComponent(redisPass)}@127.0.0.1:${queueRedisPort}`
      : defaultRedisUrl;

  return {
    ...merged,
    PERF_DATABASE_URL:
      merged.PERF_DATABASE_URL ||
      `postgresql://${encodeURIComponent(pgUser)}:${encodeURIComponent(pgPass)}@127.0.0.1:${pgPort}/${pgDb}`,
    PERF_REDIS_URL: merged.PERF_REDIS_URL || defaultRedisUrl,
    PERF_QUEUE_REDIS_URL: merged.PERF_QUEUE_REDIS_URL || defaultQueueRedisUrl,
    PERF_BASE_URL: merged.PERF_BASE_URL || `http://127.0.0.1:${lbPort}`,
    PERF_SIMULATOR_URL:
      merged.PERF_SIMULATOR_URL || `http://127.0.0.1:${simPort}`,
  };
}

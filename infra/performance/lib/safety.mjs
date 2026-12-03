import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { resolve } from 'node:path';

export const PERF_DB_IDENTITY_MARKER = 'orderflow:perf:isolated:v1';
export const PERF_SIMULATOR_SERVICE_NAME = 'orderflow-perf-payment-simulator';
export const DEFAULT_CHAOS_COMPOSE_PROJECT = 'orderflow-performance';
export const APPROVED_CHAOS_SERVICES = new Set([
  'perf-api',
  'perf-worker',
  'perf-redis',
  'perf-queue-redis',
  'perf-postgres',
  'perf-payment-sim',
  'perf-lb',
  'lgtm',
]);

const APPROVED_LOCAL_HOSTS = new Set([
  '127.0.0.1',
  'localhost',
  '::1',
  '[::1]',
  'perf-lb',
  'perf-api',
  'perf-payment-sim',
]);

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function assertPerfOptIn(env, options = {}) {
  const { destructive = false } = options;
  if (env.ORDERFLOW_PERF_ENV !== 'isolated') {
    throw new Error(
      'Fail-closed: ORDERFLOW_PERF_ENV must equal "isolated" to run performance commands.',
    );
  }
  if (destructive && env.ORDERFLOW_PERF_ALLOW_DESTRUCTIVE !== 'true') {
    throw new Error(
      'Fail-closed: destructive performance operations require ORDERFLOW_PERF_ALLOW_DESTRUCTIVE=true.',
    );
  }
}

export function assertApprovedTargetUrl(rawUrl, label = 'target') {
  if (!rawUrl || typeof rawUrl !== 'string') {
    throw new Error(`Fail-closed: missing ${label} URL.`);
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Fail-closed: invalid ${label} URL "${rawUrl}".`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Fail-closed: ${label} URL "${rawUrl}" must use http:// or https://.`,
    );
  }
  if (!APPROVED_LOCAL_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(
      `Fail-closed: ${label} host "${parsed.hostname}" is not an approved local/isolated performance target.`,
    );
  }
  return parsed;
}

export function assertSafePerfDatabaseUrl(databaseUrl) {
  if (!databaseUrl || typeof databaseUrl !== 'string') {
    throw new Error('Fail-closed: PERF_DATABASE_URL is required.');
  }
  let parsed;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    throw new Error(`Fail-closed: invalid PERF_DATABASE_URL "${databaseUrl}".`);
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error(
      `Fail-closed: database URL must use postgresql:// (got "${parsed.protocol}").`,
    );
  }
  const host = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(host) && host !== 'perf-postgres') {
    throw new Error(
      `Fail-closed: refusing non-local database host "${parsed.hostname}".`,
    );
  }
  const port = parsed.port || '5432';
  if (LOOPBACK_HOSTS.has(host) && port === '5432') {
    throw new Error(
      'Fail-closed: refusing loopback PostgreSQL port 5432 (reserved for normal development database).',
    );
  }
  const dbName = parsed.pathname.replace(/^\//, '');
  if (!/^order_flow_perf(?:_[a-z0-9_]+)?$/.test(dbName)) {
    throw new Error(
      `Fail-closed: database name "${dbName}" must match /^order_flow_perf(?:_[a-z0-9_]+)?$/.`,
    );
  }
  return { url: parsed, dbName };
}

export function assertSafePerfRedisUrl(redisUrl) {
  if (!redisUrl || typeof redisUrl !== 'string') {
    throw new Error('Fail-closed: PERF_REDIS_URL is required.');
  }
  let parsed;
  try {
    parsed = new URL(redisUrl);
  } catch {
    throw new Error(`Fail-closed: invalid PERF_REDIS_URL "${redisUrl}".`);
  }
  if (parsed.protocol !== 'redis:') {
    throw new Error(
      `Fail-closed: refusing non-redis protocol "${parsed.protocol}".`,
    );
  }
  const host = parsed.hostname.toLowerCase();
  if (
    !LOOPBACK_HOSTS.has(host) &&
    host !== 'perf-redis' &&
    host !== 'perf-queue-redis'
  ) {
    throw new Error(
      `Fail-closed: refusing non-local Redis host "${parsed.hostname}".`,
    );
  }
  const port = parsed.port || '6379';
  if (LOOPBACK_HOSTS.has(host) && port === '6379') {
    throw new Error(
      'Fail-closed: refusing loopback Redis port 6379 (reserved for normal development Redis).',
    );
  }
  return parsed;
}

export async function verifyLiveDatabaseIdentity(pool, expectedDbName) {
  const { rows } = await pool.query(`
    SELECT
      current_database() AS db_name,
      pg_catalog.shobj_description(d.oid, 'pg_database') AS db_comment
    FROM pg_database d
    WHERE d.datname = current_database()
  `);
  const row = rows[0];
  if (!row || row.db_name !== expectedDbName) {
    throw new Error(
      `Fail-closed: connected database "${row?.db_name ?? 'unknown'}" does not match expected "${expectedDbName}".`,
    );
  }
  if (row.db_comment !== PERF_DB_IDENTITY_MARKER) {
    throw new Error(
      `Fail-closed: database "${expectedDbName}" lacks identity marker "${PERF_DB_IDENTITY_MARKER}" (found "${row.db_comment ?? 'null'}").`,
    );
  }
  return row;
}

export async function verifyLiveSimulatorIdentity(
  simulatorUrl,
  expectedIdentity,
  expectedScope,
) {
  assertApprovedTargetUrl(simulatorUrl, 'simulator');
  const response = await fetch(`${simulatorUrl.replace(/\/+$/, '')}/control/identity`, {
    headers: { connection: 'close' },
  });
  if (!response.ok) {
    throw new Error(
      `Fail-closed: simulator identity probe failed with HTTP ${response.status}.`,
    );
  }
  const body = await response.json();
  if (body?.service !== PERF_SIMULATOR_SERVICE_NAME) {
    throw new Error(
      `Fail-closed: unexpected simulator service "${body?.service ?? 'unknown'}".`,
    );
  }
  if (expectedIdentity && body?.identity !== expectedIdentity) {
    throw new Error(
      `Fail-closed: simulator identity "${body?.identity}" !== expected "${expectedIdentity}".`,
    );
  }
  if (expectedScope && body?.scope !== expectedScope) {
    throw new Error(
      `Fail-closed: simulator scope "${body?.scope}" !== expected "${expectedScope}".`,
    );
  }
  return body;
}

export function assertChaosOptIn(env) {
  assertPerfOptIn(env, { destructive: true });
  if (env.ORDERFLOW_CHAOS_ALLOW !== 'true') {
    throw new Error(
      'Fail-closed: chaos experiments require ORDERFLOW_CHAOS_ALLOW=true.',
    );
  }
}

export function assertSafeComposeProjectName(projectName) {
  if (
    !projectName ||
    typeof projectName !== 'string' ||
    !/^orderflow-(performance|chaos|reliability)(-[a-z0-9-]+)?$/.test(
      projectName,
    )
  ) {
    throw new Error(
      `Fail-closed: Compose project "${projectName ?? ''}" is not an approved isolated chaos project.`,
    );
  }
  return projectName;
}

export function assertSafeChaosQueuePrefix(prefix) {
  if (
    !prefix ||
    typeof prefix !== 'string' ||
    !/^orderflow_(perf|chaos|reliability)_[a-z0-9_]+$/.test(prefix)
  ) {
    throw new Error(
      `Fail-closed: Redis queue prefix "${prefix ?? ''}" is not an approved isolated chaos namespace.`,
    );
  }
  return prefix;
}

function parseContainerEnvMap(envList) {
  const map = new Map();
  if (!Array.isArray(envList)) return map;
  for (const entry of envList) {
    if (typeof entry !== 'string') continue;
    const eq = entry.indexOf('=');
    if (eq > 0) {
      map.set(entry.slice(0, eq), entry.slice(eq + 1));
    }
  }
  return map;
}

export function verifyContainerIdentity(inspectEntry, expected) {
  const name = inspectEntry?.Name?.replace(/^\//, '') || inspectEntry?.Id || 'unknown';
  const labels = inspectEntry?.Config?.Labels ?? {};
  const actualProject = labels['com.docker.compose.project'];
  const actualService = labels['com.docker.compose.service'];

  if (actualProject !== expected.expectedProject) {
    throw new Error(
      `Fail-closed: container "${name}" belongs to Compose project "${actualProject ?? 'none'}", expected "${expected.expectedProject}".`,
    );
  }
  if (actualService !== expected.expectedService) {
    throw new Error(
      `Fail-closed: container "${name}" has service label "${actualService ?? 'none'}", expected "${expected.expectedService}".`,
    );
  }
  if (!APPROVED_CHAOS_SERVICES.has(actualService)) {
    throw new Error(
      `Fail-closed: container "${name}" service "${actualService}" is not in the chaos allowlist.`,
    );
  }

  const envMap = parseContainerEnvMap(inspectEntry?.Config?.Env);
  if (expected.expectedQueuePrefix && envMap.has('QUEUE_PREFIX')) {
    const actualPrefix = envMap.get('QUEUE_PREFIX');
    if (actualPrefix !== expected.expectedQueuePrefix) {
      throw new Error(
        `Fail-closed: container "${name}" QUEUE_PREFIX="${actualPrefix}" !== "${expected.expectedQueuePrefix}".`,
      );
    }
  }
  if (expected.expectedSimScope && envMap.has('PAYMENTS_SIMULATED_SCOPE')) {
    const actualScope = envMap.get('PAYMENTS_SIMULATED_SCOPE');
    if (actualScope !== expected.expectedSimScope) {
      throw new Error(
        `Fail-closed: container "${name}" PAYMENTS_SIMULATED_SCOPE="${actualScope}" !== "${expected.expectedSimScope}".`,
      );
    }
  }
  if (expected.expectedDbName && envMap.has('DATABASE_URL')) {
    const dbUrl = envMap.get('DATABASE_URL');
    if (
      !dbUrl?.includes(`/${expected.expectedDbName}`) ||
      /@(127\.0\.0\.1|localhost):5432\//.test(dbUrl)
    ) {
      throw new Error(
        `Fail-closed: container "${name}" DATABASE_URL does not target isolated DB "${expected.expectedDbName}".`,
      );
    }
  }
  return { name, project: actualProject, service: actualService };
}

export function verifyLiveComposeTargets(
  composeArgs,
  services,
  expected,
  env = process.env,
) {
  const verified = [];
  const expectedProject = assertSafeComposeProjectName(
    expected.expectedProject ?? DEFAULT_CHAOS_COMPOSE_PROJECT,
  );
  for (const service of services) {
    if (!APPROVED_CHAOS_SERVICES.has(service)) {
      throw new Error(
        `Fail-closed: refusing unapproved target service "${service}".`,
      );
    }
    const idsRaw = execFileSync(
      'docker',
      [...composeArgs, 'ps', '-a', '-q', service],
      { encoding: 'utf8', env },
    ).trim();
    const ids = idsRaw.split(/\r?\n/).filter(Boolean);
    if (ids.length === 0) {
      throw new Error(
        `Fail-closed: no containers found for isolated service "${service}" in project "${expectedProject}".`,
      );
    }
    const inspected = JSON.parse(
      execFileSync('docker', ['inspect', ...ids], { encoding: 'utf8', env }),
    );
    for (const entry of inspected) {
      verified.push(
        verifyContainerIdentity(entry, {
          ...expected,
          expectedProject,
          expectedService: service,
        }),
      );
    }
  }
  return verified;
}

export async function verifyLiveRedisNamespace(redis, expectedPrefix) {
  assertSafeChaosQueuePrefix(expectedPrefix);
  const pong = await redis.ping();
  if (pong !== 'PONG') {
    throw new Error(`Fail-closed: unexpected Redis PING response "${pong}".`);
  }
  const [, bullKeys] = await redis.scan('0', 'MATCH', 'bull:*', 'COUNT', '100');
  if (bullKeys.length > 0) {
    throw new Error(
      `Fail-closed: foreign default BullMQ key "${bullKeys[0]}" detected in target Redis (expected namespace "${expectedPrefix}").`,
    );
  }
  const [, devQueueKeys] = await redis.scan(
    '0',
    'MATCH',
    'orderflow-q:*',
    'COUNT',
    '100',
  );
  if (devQueueKeys.length > 0) {
    throw new Error(
      `Fail-closed: development queue key "${devQueueKeys[0]}" detected in target Redis (expected namespace "${expectedPrefix}").`,
    );
  }
  const [, expectedKeys] = await redis.scan(
    '0',
    'MATCH',
    `${expectedPrefix}:*`,
    'COUNT',
    '100',
  );
  return { prefix: expectedPrefix, matchedPrefixKeys: expectedKeys.length };
}

const ACTIVE_LOCK_TOKENS = new Map();

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

export function acquireOperationLock(
  lockDir,
  ownerId,
  options = {},
) {
  const lockToken = options.lockToken;
  if (lockToken && ACTIVE_LOCK_TOKENS.has(lockToken)) {
    return {
      lockToken,
      release: () => undefined,
    };
  }

  const operation = options.operation ?? 'chaos_experiment';
  const lockFileName = options.lockFileName ?? '.chaos-experiment.lock';
  mkdirSync(lockDir, { recursive: true });
  const lockPath = resolve(lockDir, lockFileName);
  const newToken = randomUUID();

  const tryCreate = () => {
    const fd = openSync(lockPath, 'wx');
    try {
      const payload = JSON.stringify({
        ownerId,
        experimentId: ownerId,
        operation,
        pid: process.pid,
        startedAt: new Date().toISOString(),
      });
      writeFileSync(fd, payload, 'utf8');
    } finally {
      closeSync(fd);
    }
  };

  try {
    tryCreate();
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    let existing = null;
    try {
      existing = JSON.parse(readFileSync(lockPath, 'utf8'));
    } catch {
      existing = null;
    }
    if (existing && isPidAlive(existing.pid)) {
      const label =
        operation === 'chaos_experiment'
          ? 'overlapping chaos experiment blocked'
          : `overlapping ${operation} blocked (overlapping chaos experiment blocked)`;
      throw new Error(
        `Fail-closed: ${label} ("${existing.operation ?? 'operation'}:${existing.ownerId ?? existing.experimentId}" running under pid ${existing.pid}).`,
      );
    }
    try {
      unlinkSync(lockPath);
    } catch {
      // Next tryCreate fails closed if another process won the race.
    }
    tryCreate();
  }

  ACTIVE_LOCK_TOKENS.set(newToken, lockPath);
  let released = false;
  return {
    lockToken: newToken,
    release() {
      if (released) return;
      released = true;
      ACTIVE_LOCK_TOKENS.delete(newToken);
      try {
        unlinkSync(lockPath);
      } catch {
        // Ignore if already removed.
      }
    },
  };
}

export function assertSafeRestoreDatabaseName(sourceDbName, restoreDbName) {
  if (sourceDbName !== 'order_flow_perf') {
    throw new Error(
      `Fail-closed: refusing backup/restore drill against unexpected source DB "${sourceDbName}".`,
    );
  }
  if (
    !restoreDbName ||
    typeof restoreDbName !== 'string' ||
    restoreDbName === sourceDbName ||
    !/^order_flow_perf_restore_drill_[a-z0-9_]+$/.test(restoreDbName)
  ) {
    throw new Error(
      `Fail-closed: invalid isolated restore DB name "${restoreDbName ?? ''}".`,
    );
  }
  return restoreDbName;
}

export function execFileSyncBounded(command, args, options = {}) {
  return execFileSync(command, args, {
    timeout: options.timeoutMs ?? 60_000,
    killSignal: 'SIGKILL',
    ...options,
  });
}

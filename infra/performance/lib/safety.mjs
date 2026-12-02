export const PERF_DB_IDENTITY_MARKER = 'orderflow:perf:isolated:v1';
export const PERF_SIMULATOR_SERVICE_NAME = 'orderflow-perf-payment-simulator';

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
  if (!LOOPBACK_HOSTS.has(host) && host !== 'perf-redis') {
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

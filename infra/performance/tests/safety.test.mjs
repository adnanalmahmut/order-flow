import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertApprovedTargetUrl,
  assertPerfOptIn,
  assertSafePerfDatabaseUrl,
  assertSafePerfRedisUrl,
  PERF_DB_IDENTITY_MARKER,
  PERF_SIMULATOR_SERVICE_NAME,
  verifyLiveDatabaseIdentity,
  verifyLiveSimulatorIdentity,
} from '../lib/safety.mjs';
import { createSimulatorServer } from '../simulator/server.mjs';

test('assertPerfOptIn rejects missing opt-in and destructive opt-in', () => {
  assert.throws(() => assertPerfOptIn({}), /ORDERFLOW_PERF_ENV/);
  assert.throws(
    () => assertPerfOptIn({ ORDERFLOW_PERF_ENV: 'development' }),
    /ORDERFLOW_PERF_ENV/,
  );
  assert.doesNotThrow(() =>
    assertPerfOptIn({ ORDERFLOW_PERF_ENV: 'isolated' }),
  );
  assert.throws(
    () =>
      assertPerfOptIn({ ORDERFLOW_PERF_ENV: 'isolated' }, { destructive: true }),
    /ORDERFLOW_PERF_ALLOW_DESTRUCTIVE/,
  );
  assert.doesNotThrow(() =>
    assertPerfOptIn(
      {
        ORDERFLOW_PERF_ENV: 'isolated',
        ORDERFLOW_PERF_ALLOW_DESTRUCTIVE: 'true',
      },
      { destructive: true },
    ),
  );
});

test('assertApprovedTargetUrl accepts local targets and rejects external hosts', () => {
  assert.doesNotThrow(() =>
    assertApprovedTargetUrl('http://127.0.0.1:4100', 'base'),
  );
  assert.doesNotThrow(() =>
    assertApprovedTargetUrl('http://perf-lb:4100', 'base'),
  );
  assert.throws(
    () => assertApprovedTargetUrl('https://api.orderflow.example.com', 'base'),
    /not an approved local\/isolated/,
  );
  assert.throws(
    () => assertApprovedTargetUrl('ftp://127.0.0.1:4100', 'base'),
    /http:\/\/ or https:\/\//,
  );
});

test('assertSafePerfDatabaseUrl rejects dev database and accepts isolated perf DB', () => {
  assert.throws(
    () =>
      assertSafePerfDatabaseUrl(
        'postgresql://postgres:postgres@localhost:5432/order_flow',
      ),
    /port 5432/,
  );
  assert.throws(
    () =>
      assertSafePerfDatabaseUrl(
        'postgresql://postgres:postgres@127.0.0.1:55432/order_flow',
      ),
    /order_flow_perf/,
  );
  assert.throws(
    () =>
      assertSafePerfDatabaseUrl(
        'postgresql://postgres:postgres@prod-db.internal:55432/order_flow_perf',
      ),
    /non-local database host/,
  );
  const ok = assertSafePerfDatabaseUrl(
    'postgresql://perf_user:secret@127.0.0.1:55432/order_flow_perf',
  );
  assert.equal(ok.dbName, 'order_flow_perf');
});

test('assertSafePerfRedisUrl rejects dev Redis and accepts isolated perf Redis', () => {
  assert.throws(
    () => assertSafePerfRedisUrl('redis://:pass@127.0.0.1:6379'),
    /port 6379/,
  );
  assert.throws(
    () => assertSafePerfRedisUrl('redis://:pass@redis.prod.internal:56379'),
    /non-local Redis host/,
  );
  assert.doesNotThrow(() =>
    assertSafePerfRedisUrl('redis://:pass@127.0.0.1:56379'),
  );
});

test('verifyLiveDatabaseIdentity enforces database name and comment marker', async () => {
  await assert.rejects(
    () =>
      verifyLiveDatabaseIdentity(
        {
          query: async () => ({
            rows: [{ db_name: 'order_flow', db_comment: null }],
          }),
        },
        'order_flow_perf',
      ),
    /does not match expected/,
  );

  await assert.rejects(
    () =>
      verifyLiveDatabaseIdentity(
        {
          query: async () => ({
            rows: [{ db_name: 'order_flow_perf', db_comment: 'wrong' }],
          }),
        },
        'order_flow_perf',
      ),
    /lacks identity marker/,
  );

  const ok = await verifyLiveDatabaseIdentity(
    {
      query: async () => ({
        rows: [
          {
            db_name: 'order_flow_perf',
            db_comment: PERF_DB_IDENTITY_MARKER,
          },
        ],
      }),
    },
    'order_flow_perf',
  );
  assert.equal(ok.db_comment, PERF_DB_IDENTITY_MARKER);
});

test('verifyLiveSimulatorIdentity verifies service, identity, and scope', async () => {
  const sim = createSimulatorServer({
    identity: 'test-sim-id',
    scope: 'sim_test',
  });
  const info = await sim.start(0, '127.0.0.1');
  try {
    const body = await verifyLiveSimulatorIdentity(
      info.url,
      'test-sim-id',
      'sim_test',
    );
    assert.equal(body.service, PERF_SIMULATOR_SERVICE_NAME);

    await assert.rejects(
      () => verifyLiveSimulatorIdentity(info.url, 'wrong-id', 'sim_test'),
      /simulator identity/,
    );
    await assert.rejects(
      () => verifyLiveSimulatorIdentity(info.url, 'test-sim-id', 'wrong_scope'),
      /simulator scope/,
    );
  } finally {
    await sim.close();
  }
});

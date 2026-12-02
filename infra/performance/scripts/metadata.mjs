import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import { resolve } from 'node:path';
import { loadApiDependencies } from '../lib/api-deps.mjs';
import { loadPerfEnv, REPO_ROOT } from '../lib/env.mjs';

function safeGit(args) {
  try {
    return execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

function getDockerImageInfo(imageTag) {
  try {
    const raw = execFileSync(
      'docker',
      ['image', 'inspect', imageTag, '--format', '{{.Id}} {{.Created}}'],
      { encoding: 'utf8' },
    ).trim();
    const [id, created] = raw.split(' ');
    const nodeVersion = execFileSync(
      'docker',
      ['run', '--rm', '--entrypoint', 'node', imageTag, '-v'],
      { encoding: 'utf8' },
    ).trim();
    return { imageTag, imageId: id, created, nodeVersion };
  } catch {
    return { imageTag, imageId: null, created: null, nodeVersion: process.version };
  }
}

function getK6Version(k6Image) {
  try {
    return execFileSync(
      'docker',
      ['run', '--rm', k6Image, 'version'],
      { encoding: 'utf8' },
    ).trim();
  } catch {
    return k6Image;
  }
}

export async function collectRunMetadata(options = {}) {
  const env = loadPerfEnv(options.envOverrides);
  const { Pool, Redis } = await loadApiDependencies();

  const pool = new Pool({ connectionString: env.PERF_DATABASE_URL });
  const redis = new Redis(env.PERF_REDIS_URL, {
    maxRetriesPerRequest: 2,
    connectTimeout: 5_000,
  });

  let postgresVersion = null;
  let redisVersion = null;
  let simulatorIdentity = null;

  try {
    const pgRes = await pool.query('SELECT version() AS version');
    postgresVersion = pgRes.rows[0]?.version ?? null;
  } catch {
    postgresVersion = null;
  } finally {
    await pool.end().catch(() => {});
  }

  try {
    const info = await redis.info('server');
    const match = info.match(/redis_version:([^\r\n]+)/);
    redisVersion = match ? match[1].trim() : null;
  } catch {
    redisVersion = null;
  } finally {
    await redis.quit().catch(() => redis.disconnect());
  }

  try {
    const res = await fetch(`${env.PERF_SIMULATOR_URL.replace(/\/+$/, '')}/control/identity`, {
      headers: { connection: 'close' },
    });
    if (res.ok) simulatorIdentity = await res.json();
  } catch {
    simulatorIdentity = null;
  }

  let manifestMeta = null;
  if (options.manifestHostPath) {
    try {
      const m = JSON.parse(readFileSync(options.manifestHostPath, 'utf8'));
      manifestMeta = {
        dataset: m.dataset,
        seed: m.seed,
        seededAt: m.seededAt,
        counts: m.counts,
      };
    } catch {
      manifestMeta = null;
    }
  }

  const runtimeImage = getDockerImageInfo(env.PERF_RUNTIME_IMAGE);
  const cpus = os.cpus();

  return {
    schemaVersion: 1,
    capturedAt: new Date().toISOString(),
    runId: options.runId ?? env.PERF_RUN_ID ?? 'manual-run',
    source: {
      commit: safeGit(['rev-parse', 'HEAD']),
      describe: safeGit(['describe', '--tags', '--always', '--dirty']),
      branch: safeGit(['rev-parse', '--abbrev-ref', 'HEAD']),
      dirty: Boolean(safeGit(['status', '--porcelain'])),
      runtimeImage,
    },
    versions: {
      k6Image: env.PERF_K6_IMAGE,
      k6Version: getK6Version(env.PERF_K6_IMAGE),
      nodeHostVersion: process.version,
      nodeContainerVersion: runtimeImage.nodeVersion,
      postgresVersion,
      redisVersion,
    },
    host: {
      platform: os.platform(),
      release: os.release(),
      arch: os.arch(),
      cpuCount: cpus.length,
      cpuModel: cpus[0]?.model ?? null,
      totalMemoryBytes: os.totalmem(),
    },
    resourceLimits: {
      postgres: {
        cpus: env.PERF_POSTGRES_CPUS,
        memory: env.PERF_POSTGRES_MEM,
        maxConnections: Number(env.PERF_POSTGRES_MAX_CONNECTIONS),
      },
      redis: {
        cpus: env.PERF_REDIS_CPUS,
        memory: env.PERF_REDIS_MEM,
      },
      lb: {
        cpus: env.PERF_LB_CPUS,
        memory: env.PERF_LB_MEM,
      },
      simulator: {
        cpus: env.PERF_SIMULATOR_CPUS,
        memory: env.PERF_SIMULATOR_MEM,
      },
      api: {
        replicas: Number(env.PERF_API_REPLICAS),
        cpusPerReplica: env.PERF_API_CPUS,
        memoryPerReplica: env.PERF_API_MEM,
        dbPoolMaxPerReplica: Number(env.PERF_API_DB_POOL_MAX),
      },
      worker: {
        replicas: Number(env.PERF_WORKER_REPLICAS),
        cpusPerReplica: env.PERF_WORKER_CPUS,
        memoryPerReplica: env.PERF_WORKER_MEM,
        dbPoolMaxPerReplica: Number(env.PERF_WORKER_DB_POOL_MAX),
        queueConcurrencyPerReplica: Number(env.PERF_QUEUE_CONCURRENCY),
      },
      k6: {
        cpus: env.PERF_K6_CPUS,
        memory: env.PERF_K6_MEM,
      },
    },
    runtimeConfig: {
      dbPoolConnectionTimeoutMs: Number(env.PERF_DB_POOL_CONN_TIMEOUT_MS),
      dbPoolIdleTimeoutMs: Number(env.PERF_DB_POOL_IDLE_TIMEOUT_MS),
      outboxRelayIntervalMs: Number(env.PERF_OUTBOX_RELAY_INTERVAL_MS),
      outboxRelayBatchSize: Number(env.PERF_OUTBOX_RELAY_BATCH_SIZE),
      paymentsReconciliationIntervalMs: Number(
        env.PERF_PAYMENTS_RECONCILIATION_INTERVAL_MS,
      ),
      paymentsReconciliationBatchSize: Number(
        env.PERF_PAYMENTS_RECONCILIATION_BATCH_SIZE,
      ),
      checkoutSweepIntervalMs: Number(env.PERF_CHECKOUT_SWEEP_INTERVAL_MS),
      checkoutReservationTtlMinutes: Number(
        env.PERF_CHECKOUT_RESERVATION_TTL_MINUTES,
      ),
      logLevel: env.PERF_LOG_LEVEL,
    },
    telemetry: {
      otelSdkDisabled: env.PERF_OTEL_SDK_DISABLED === 'true',
      observabilityOverlay: env.PERF_OBSERVABILITY === 'true',
      tracesSampler: env.PERF_OTEL_TRACES_SAMPLER,
      tracesSamplerArg: Number(env.PERF_OTEL_TRACES_SAMPLER_ARG),
      metricExportIntervalMs: Number(env.PERF_OTEL_METRIC_EXPORT_INTERVAL),
      logsExporter: env.PERF_OTEL_LOGS_EXPORTER,
    },
    simulator: simulatorIdentity,
    rateLimit: {
      profile: env.PERF_RATE_LIMIT_PROFILE,
      throttleTtlMs: Number(env.PERF_THROTTLE_TTL_MS),
      throttleLimit: Number(env.PERF_THROTTLE_LIMIT),
      authRateLimitEnabled: env.PERF_AUTH_RATE_LIMIT_ENABLED === 'true',
    },
    dataset: manifestMeta,
    workload: options.workload ?? {},
  };
}

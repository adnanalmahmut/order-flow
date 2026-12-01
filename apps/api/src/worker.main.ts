import { startTelemetry } from './infrastructure/observability/telemetry.bootstrap.js';

// Telemetry must be registered before the worker graph imports pg, redis,
// ioredis or BullMQ, so the worker is loaded dynamically afterwards.
startTelemetry({ role: 'worker' });

const { bootstrapWorker } = await import(
  /* webpackChunkName: "worker-runtime" */ './worker.bootstrap.js'
);
await bootstrapWorker();

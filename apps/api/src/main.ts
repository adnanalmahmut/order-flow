import { startTelemetry } from './infrastructure/observability/telemetry.bootstrap.js';

// Telemetry must be registered before the application graph imports pg,
// redis, ioredis or http, so the application is loaded dynamically afterwards.
startTelemetry({ role: 'api' });

const { bootstrapApi } = await import(
  /* webpackChunkName: "api-runtime" */ './api.bootstrap.js'
);
await bootstrapApi();

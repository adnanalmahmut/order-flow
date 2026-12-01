import { startTelemetry } from './infrastructure/observability/telemetry.bootstrap.js';

// One-shot operator commands stay dark unless ORDERFLOW_TELEMETRY_CLI_ENABLED=true.
startTelemetry({ role: 'cli' });

const { runMessagingCli } = await import(
  /* webpackChunkName: "messaging-cli-runtime" */ './messaging-cli.command.js'
);
await runMessagingCli();

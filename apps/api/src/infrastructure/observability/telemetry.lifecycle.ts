import { Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { getTelemetryRuntime } from './telemetry.bootstrap.js';

/**
 * Flushes and stops the SDK. TelemetryModule is global, and Nest runs global
 * modules' shutdown hooks after every other module, so spans and metrics
 * produced while queues, schedulers and pools drain are still exported. The
 * runtime bounds the flush by the exporter timeout, keeping it inside the
 * existing shutdown budget; no extra signal handlers are installed.
 */
@Injectable()
export class TelemetryLifecycle implements OnApplicationShutdown {
  async onApplicationShutdown(): Promise<void> {
    await getTelemetryRuntime().shutdown();
  }
}

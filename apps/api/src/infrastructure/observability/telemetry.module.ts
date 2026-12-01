import { Global, Module } from '@nestjs/common';
import { TelemetryLifecycle } from './telemetry.lifecycle.js';

@Global()
@Module({
  providers: [TelemetryLifecycle],
})
export class TelemetryModule {}

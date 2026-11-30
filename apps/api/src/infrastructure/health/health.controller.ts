import {
  Controller,
  Get,
  SerializeOptions,
  VERSION_NEUTRAL,
} from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { AllowAnonymous } from '@thallesp/nestjs-better-auth';

import { LivenessResponseSchema } from './dto/liveness-response.dto.js';
import { ReadinessResponseSchema } from './dto/readiness-response.dto.js';
import { HealthService } from './health.service.js';

@AllowAnonymous()
@SkipThrottle()
@Controller({ path: 'health', version: VERSION_NEUTRAL })
export class HealthController {
  constructor(private readonly healthService: HealthService) {}

  @Get('live')
  @SerializeOptions({ schema: LivenessResponseSchema })
  getLive() {
    return this.healthService.getLiveness();
  }

  @Get('ready')
  @SerializeOptions({ schema: ReadinessResponseSchema })
  getReady() {
    return this.healthService.getReadiness();
  }
}

import {
  Controller,
  Get,
  SerializeOptions,
  VERSION_NEUTRAL,
} from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { AllowAnonymous } from '@thallesp/nestjs-better-auth';

import { ApiProblemResponses } from '../../openapi/problem-responses.js';
import { LivenessResponseSchema } from './dto/liveness-response.dto.js';
import { ReadinessResponseSchema } from './dto/readiness-response.dto.js';
import { HealthService } from './health.service.js';

@AllowAnonymous()
@ApiTags('Health')
@SkipThrottle()
@Controller({ path: 'health', version: VERSION_NEUTRAL })
export class HealthController {
  constructor(private readonly healthService: HealthService) {}

  @Get('live')
  @ApiOperation({ summary: 'Check application liveness' })
  @ApiOkResponse({ standardSchema: LivenessResponseSchema })
  @SerializeOptions({ schema: LivenessResponseSchema })
  getLive() {
    return this.healthService.getLiveness();
  }

  @Get('ready')
  @ApiOperation({
    summary: 'Check application readiness (PostgreSQL & Redis connectivity)',
  })
  @ApiOkResponse({ standardSchema: ReadinessResponseSchema })
  @ApiProblemResponses({ 503: 'Service not ready' })
  @SerializeOptions({ schema: ReadinessResponseSchema })
  getReady() {
    return this.healthService.getReadiness();
  }
}

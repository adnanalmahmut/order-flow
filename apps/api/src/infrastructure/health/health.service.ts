import { InjectRedis } from '@nestjs-redis/client';
import {
  Inject,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { Pool } from 'pg';
import type { RedisClientType } from 'redis';

import { appConfig } from '../../config/index.js';
import { POSTGRES_POOL } from '../database/database.constants.js';
import type { LivenessResponseDto } from './dto/liveness-response.dto.js';
import type { ReadinessResponseDto } from './dto/readiness-response.dto.js';

@Injectable()
export class HealthService {
  constructor(
    @Inject(appConfig.KEY)
    private readonly config: ConfigType<typeof appConfig>,

    @InjectRedis()
    private readonly redis: RedisClientType,

    @Inject(POSTGRES_POOL)
    private readonly postgres: Pool,
  ) {}

  getLiveness(): LivenessResponseDto {
    return {
      status: 'ok',
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      service: this.config.name,
      environment: this.config.env,
    };
  }

  async getReadiness(): Promise<ReadinessResponseDto> {
    try {
      const [redisResult] = await Promise.all([
        this.redis.ping(),
        this.postgres.query('SELECT 1'),
      ]);

      if (redisResult !== 'PONG') {
        throw new Error('Redis health check failed');
      }

      return {
        status: 'ok',
        timestamp: new Date().toISOString(),
        service: this.config.name,
        environment: this.config.env,
        checks: {
          redis: 'ok',
          database: 'ok',
        },
      };
    } catch {
      throw new ServiceUnavailableException({
        statusCode: 503,
        error: 'Service Unavailable',
        message: 'Service not ready',
        code: 'SERVICE_NOT_READY',
      });
    }
  }
}

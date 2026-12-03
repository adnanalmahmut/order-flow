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

export const DEFAULT_READINESS_TIMEOUT_MS = 2_000;

async function withTimeout<T>(
  work: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

@Injectable()
export class HealthService {
  private inFlightReadiness: Promise<ReadinessResponseDto> | null = null;
  private draining = false;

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

  /** Report not-ready from now on while requests continue to be served. */
  beginDrain(): void {
    this.draining = true;
  }

  getReadiness(
    timeoutMs = DEFAULT_READINESS_TIMEOUT_MS,
  ): Promise<ReadinessResponseDto> {
    if (this.draining) {
      return Promise.reject(notReady());
    }
    if (this.inFlightReadiness) {
      return this.inFlightReadiness;
    }

    const probe = this.executeReadinessCheck(timeoutMs).finally(() => {
      if (this.inFlightReadiness === probe) {
        this.inFlightReadiness = null;
      }
    });
    this.inFlightReadiness = probe;
    return probe;
  }

  private async executeReadinessCheck(
    timeoutMs: number,
  ): Promise<ReadinessResponseDto> {
    try {
      const [redisResult] = await Promise.all([
        withTimeout(this.redis.ping(), timeoutMs, 'Redis readiness check'),
        withTimeout(
          this.postgres.query('SELECT 1'),
          timeoutMs,
          'PostgreSQL readiness check',
        ),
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
      throw notReady();
    }
  }
}

function notReady(): ServiceUnavailableException {
  return new ServiceUnavailableException({
    statusCode: 503,
    error: 'Service Unavailable',
    message: 'Service not ready',
    code: 'SERVICE_NOT_READY',
  });
}

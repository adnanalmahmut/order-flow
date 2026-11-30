import { RedisToken } from '@nestjs-redis/client';
import { ServiceUnavailableException } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { appConfig } from '../../../config/index.js';
import { POSTGRES_POOL } from '../../database/database.constants.js';
import { HealthService } from '../health.service.js';

describe('HealthService', () => {
  let service: HealthService;

  const mockConfig = {
    name: 'order-flow-api',
    env: 'test',
  };

  const mockRedis = {
    ping: vi.fn(),
  };

  const mockPostgres = {
    query: vi.fn(),
  };

  beforeEach(async () => {
    vi.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        HealthService,
        {
          provide: appConfig.KEY,
          useValue: mockConfig,
        },
        {
          provide: RedisToken(),
          useValue: mockRedis,
        },
        {
          provide: POSTGRES_POOL,
          useValue: mockPostgres,
        },
      ],
    }).compile();

    service = module.get<HealthService>(HealthService);
  });

  describe('getLiveness', () => {
    it('returns liveness health status', () => {
      const response = service.getLiveness();
      expect(response).toEqual({
        status: 'ok',
        timestamp: expect.any(String),
        uptime: expect.any(Number),
        service: mockConfig.name,
        environment: mockConfig.env,
      });
    });
  });

  describe('getReadiness', () => {
    it('returns readiness status when Redis and PostgreSQL are healthy', async () => {
      mockRedis.ping.mockResolvedValue('PONG');
      mockPostgres.query.mockResolvedValue({ rows: [{ '?column?': 1 }] });

      const response = await service.getReadiness();

      expect(mockRedis.ping).toHaveBeenCalledTimes(1);
      expect(mockPostgres.query).toHaveBeenCalledWith('SELECT 1');
      expect(response).toEqual({
        status: 'ok',
        timestamp: expect.any(String),
        service: mockConfig.name,
        environment: mockConfig.env,
        checks: {
          redis: 'ok',
          database: 'ok',
        },
      });
    });

    it('throws ServiceUnavailableException when Redis connection fails', async () => {
      mockRedis.ping.mockRejectedValue(new Error('Redis connection refused'));
      mockPostgres.query.mockResolvedValue({ rows: [] });

      await expect(service.getReadiness()).rejects.toThrow(
        ServiceUnavailableException,
      );
    });

    it('throws ServiceUnavailableException when Redis returns non-PONG', async () => {
      mockRedis.ping.mockResolvedValue('UNEXPECTED');
      mockPostgres.query.mockResolvedValue({ rows: [] });

      await expect(service.getReadiness()).rejects.toThrow(
        ServiceUnavailableException,
      );
    });

    it('throws ServiceUnavailableException when PostgreSQL query fails', async () => {
      mockRedis.ping.mockResolvedValue('PONG');
      mockPostgres.query.mockRejectedValue(new Error('PostgreSQL timeout'));

      await expect(service.getReadiness()).rejects.toThrow(
        ServiceUnavailableException,
      );
    });
  });
});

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
    it('reports not ready after a drain begins without probing dependencies', async () => {
      mockRedis.ping.mockResolvedValue('PONG');
      mockPostgres.query.mockResolvedValue({ rows: [{ '?column?': 1 }] });
      await expect(service.getReadiness()).resolves.toMatchObject({
        status: 'ok',
      });

      service.beginDrain();
      vi.clearAllMocks();

      await expect(service.getReadiness()).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(mockRedis.ping).not.toHaveBeenCalled();
      expect(mockPostgres.query).not.toHaveBeenCalled();
      expect(service.getLiveness().status).toBe('ok');
    });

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

    it('bounds stalled Redis or PostgreSQL readiness checks by timeout', async () => {
      mockRedis.ping.mockImplementation(() => new Promise(() => undefined));
      mockPostgres.query.mockResolvedValue({ rows: [] });

      const started = Date.now();
      await expect(service.getReadiness(30)).rejects.toThrow(
        ServiceUnavailableException,
      );
      expect(Date.now() - started).toBeLessThan(1_000);
    });

    it('coalesces concurrent readiness probes to avoid dependency stampedes', async () => {
      let releasePostgres!: () => void;
      mockRedis.ping.mockResolvedValue('PONG');
      mockPostgres.query.mockImplementation(
        () =>
          new Promise((resolve) => {
            releasePostgres = () => resolve({ rows: [{ '?column?': 1 }] });
          }),
      );

      const first = service.getReadiness(1_000);
      const second = service.getReadiness(1_000);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(mockPostgres.query).toHaveBeenCalledTimes(1);
      expect(mockRedis.ping).toHaveBeenCalledTimes(1);

      releasePostgres();
      const [r1, r2] = await Promise.all([first, second]);
      expect(r1.status).toBe('ok');
      expect(r2.status).toBe('ok');
    });
  });
});

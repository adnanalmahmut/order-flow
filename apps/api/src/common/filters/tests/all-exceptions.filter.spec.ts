import { Writable } from 'node:stream';
import { Controller, ForbiddenException, Get } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { NextFunction, Request, Response } from 'express';
import { LoggerModule } from 'nestjs-pino';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { ApiException } from '../../exceptions/api.exception.js';
import { resolveRequestId } from '../../http/request-id.js';
import { ValidationException } from '../../validation/validation.exception.js';
import { AllExceptionsFilter } from '../all-exceptions.filter.js';

class TaskFailedException extends ApiException {
  constructor() {
    super(
      {
        statusCode: 500,
        error: 'Internal Server Error',
        message: 'Internal task details',
        code: 'TASK_FAILED',
      },
      {
        event: 'task_failed',
        code: 'TASK_FAILED',
        reason: 'task_unavailable',
        message: 'Task failed',
      },
    );
  }
}

@Controller('filter-probe')
class FilterProbeController {
  @Get('task')
  task() {
    throw new TaskFailedException();
  }

  @Get('forbidden')
  forbidden() {
    throw new ForbiddenException('Access denied');
  }

  @Get('validation')
  validation() {
    throw new ValidationException([
      { path: 'name', code: 'too_small', message: 'Name is too short' },
    ]);
  }

  @Get('unexpected')
  unexpected() {
    throw new Error('Unexpected internal details');
  }
}

describe('AllExceptionsFilter', () => {
  let app: NestExpressApplication;
  const records: Record<string, unknown>[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      records.push(JSON.parse(String(chunk)) as Record<string, unknown>);
      callback();
    },
  });

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [
        LoggerModule.forRoot({
          pinoHttp: [
            { level: 'error', autoLogging: false, quietReqLogger: true },
            stream,
          ],
        }),
      ],
      controllers: [FilterProbeController],
      providers: [
        {
          provide: APP_FILTER,
          useClass: AllExceptionsFilter,
        },
      ],
    }).compile();

    app = module.createNestApplication<NestExpressApplication>({
      logger: false,
    });
    app.use((req: Request, res: Response, next: NextFunction) => {
      resolveRequestId(req, res);
      next();
    });
    await app.init();
  });

  beforeEach(() => {
    records.length = 0;
  });

  afterAll(async () => {
    await app?.close();
    stream.end();
  });

  it('logs structured context for 500 ApiException while keeping response generic', async () => {
    const response = await request(app.getHttpServer())
      .get('/filter-probe/task?diagnostic=omit-from-structured-log')
      .expect(500);

    expect(response.body).toMatchObject({
      type: 'about:blank',
      status: 500,
      code: 'INTERNAL_SERVER_ERROR',
      detail: 'Internal server error',
      requestId: response.headers['x-request-id'],
    });
    expect(response.body.reason).toBeUndefined();
    expect(response.headers['content-type']).toContain(
      'application/problem+json',
    );

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      event: 'task_failed',
      code: 'TASK_FAILED',
      reason: 'task_unavailable',
      msg: 'Task failed',
      requestId: response.headers['x-request-id'],
      method: 'GET',
      route: '/filter-probe/task',
    });
    expect(JSON.stringify(records)).not.toContain('omit-from-structured-log');
  });

  it('preserves validation field errors in 400 responses', async () => {
    const response = await request(app.getHttpServer())
      .get('/filter-probe/validation')
      .expect(400);

    expect(response.body).toMatchObject({
      code: 'VALIDATION_ERROR',
      errors: [
        { path: 'name', code: 'too_small', message: 'Name is too short' },
      ],
    });
    expect(records).toHaveLength(0);
  });

  it('formats standard 4xx HttpException as problem details', async () => {
    const response = await request(app.getHttpServer())
      .get('/filter-probe/forbidden')
      .expect(403);

    expect(response.body).toMatchObject({
      type: 'about:blank',
      status: 403,
      code: 'FORBIDDEN',
      detail: 'Access denied',
      requestId: response.headers['x-request-id'],
    });
    expect(records).toHaveLength(0);
  });

  it('logs unexpected errors and hides internal message from response', async () => {
    const response = await request(app.getHttpServer())
      .get('/filter-probe/unexpected')
      .expect(500);

    expect(response.body.detail).toBe('Internal server error');
    expect(JSON.stringify(response.body)).not.toContain(
      'Unexpected internal details',
    );
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      msg: 'Unhandled HTTP exception',
      err: { message: 'Unexpected internal details' },
    });
  });
});

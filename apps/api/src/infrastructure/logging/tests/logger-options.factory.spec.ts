import { createServer } from 'node:http';
import { Writable } from 'node:stream';
import { pinoHttp, type Options } from 'pino-http';
import request from 'supertest';
import { expect, it } from 'vitest';
import { createLoggerOptions } from '../logger-options.factory.js';

it('keeps authentication credentials and query tokens out of HTTP logs', async () => {
  const lines: string[] = [];

  const stream = new Writable({
    write(chunk, _encoding, done) {
      lines.push(String(chunk));
      done();
    },
  });

  const { pinoHttp: options } = createLoggerOptions(
    {
      env: 'test',
      name: 'test',
      port: 4000,
      url: undefined,
      docsEnabled: true,
      shutdownDrainMs: 0,
    },
    { level: 'info', pretty: false },
  );

  const middleware = pinoHttp(options as Options, stream);

  const server = createServer((req, res) => {
    Object.assign(req, {
      query: {
        token: 'LOG_PRIVATE_MARKER',
      },
    });

    middleware(req, res);

    res.setHeader('Set-Cookie', 'session=LOG_PRIVATE_MARKER');

    req.log.info({
      session: {
        id: 'LOG_PRIVATE_MARKER',
      },
      token: 'LOG_PRIVATE_MARKER',
      accessToken: 'LOG_PRIVATE_MARKER',
      refreshToken: 'LOG_PRIVATE_MARKER',
      password: 'LOG_PRIVATE_MARKER',
      connectionString: 'LOG_PRIVATE_MARKER',
    });

    res.end('ok');
  });

  await request(server)
    .get('/api/auth/verify-email?token=LOG_PRIVATE_MARKER')
    .set('Authorization', 'Bearer LOG_PRIVATE_MARKER')
    .set('X-API-Key', 'LOG_PRIVATE_MARKER')
    .set('Cookie', 'session=LOG_PRIVATE_MARKER')
    .expect(200);

  await request(server)
    .get('/api/auth/reset-password/LOG_PRIVATE_MARKER')
    .expect(200);

  const output = lines.join('');

  expect(output.includes('LOG_PRIVATE_MARKER')).toBe(false);
  expect(output).toContain('/api/auth');
});

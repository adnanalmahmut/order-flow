import { pinoHttp } from 'pino-http';
import { expect, it } from 'vitest';
import { appConfig, loggingConfig } from '../../config/index.js';
import { createLoggerOptions } from './logger-options.factory.js';

it('omits payment and session credentials from the emitted HTTP log', () => {
  const options = createLoggerOptions(appConfig(), loggingConfig()).pinoHttp;
  if (!options || Array.isArray(options) || 'write' in options) {
    throw new Error('Expected Pino HTTP options');
  }
  const chunks: string[] = [];
  const { logger } = pinoHttp(
    { ...options, level: 'info', transport: undefined },
    { write: (chunk: string) => chunks.push(chunk) },
  );
  const marker = 'sensitive-fixture-value';
  logger.info({
    req: {
      method: 'POST',
      url: '/api/webhooks/stripe?value=' + marker,
      headers: {
        'stripe-signature': marker,
        'idempotency-key': marker,
        cookie: marker,
        authorization: marker,
      },
      body: { nested: marker },
      rawBody: Buffer.from(marker),
    },
    clientSecret: marker,
    idempotencyKey: marker,
    webhookSecret: marker,
    sessionId: marker,
  });
  const output = chunks.join('');
  expect(output).toContain('/api/webhooks/stripe');
  expect(output.includes(marker)).toBe(false);
  expect(output.includes('rawBody')).toBe(false);
});

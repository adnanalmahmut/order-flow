import { afterEach, describe, expect, it } from 'vitest';
import checkoutConfig from './checkout.config.js';

describe('checkoutConfig', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('uses safe defaults and disables background sweep in test environment', () => {
    delete process.env.CHECKOUT_EXPIRATION_SWEEP_ENABLED;
    delete process.env.CHECKOUT_EXPIRATION_SWEEP_INTERVAL_MS;
    delete process.env.CHECKOUT_EXPIRATION_SWEEP_BATCH_SIZE;
    delete process.env.CHECKOUT_RESERVATION_TTL_MINUTES;

    process.env.NODE_ENV = 'test';
    expect(checkoutConfig()).toEqual({
      sweepEnabled: false,
      sweepIntervalMs: 30_000,
      sweepBatchSize: 50,
      reservationTtlMinutes: 15,
    });

    process.env.NODE_ENV = 'development';
    expect(checkoutConfig().sweepEnabled).toBe(true);
  });

  it('allows explicit overrides and rejects out-of-range values', () => {
    process.env.NODE_ENV = 'test';
    process.env.CHECKOUT_EXPIRATION_SWEEP_ENABLED = 'true';
    process.env.CHECKOUT_EXPIRATION_SWEEP_INTERVAL_MS = '5000';
    process.env.CHECKOUT_EXPIRATION_SWEEP_BATCH_SIZE = '25';
    process.env.CHECKOUT_RESERVATION_TTL_MINUTES = '15';

    expect(checkoutConfig()).toEqual({
      sweepEnabled: true,
      sweepIntervalMs: 5000,
      sweepBatchSize: 25,
      reservationTtlMinutes: 15,
    });

    process.env.CHECKOUT_EXPIRATION_SWEEP_BATCH_SIZE = '0';
    expect(() => checkoutConfig()).toThrow();
  });
});

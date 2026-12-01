import { afterEach, describe, expect, it } from 'vitest';
import paymentsConfig from './payments.config.js';

const ORIGINAL_ENV = { ...process.env };

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe('paymentsConfig', () => {
  it('defaults to disabled provider and test-disabled reconciliation', () => {
    delete process.env.PAYMENTS_PROVIDER;
    delete process.env.PAYMENTS_RECONCILIATION_ENABLED;
    process.env.NODE_ENV = 'test';

    const cfg = paymentsConfig();
    expect(cfg).toMatchObject({
      provider: 'disabled',
      simulatedScope: 'sim_default',
      reconciliationEnabled: false,
      reconciliationIntervalMs: 15_000,
      reconciliationBatchSize: 25,
      providerTimeoutMs: 10_000,
      claimLeaseMs: 30_000,
      idempotencyReplayWindowMs: 82_800_000,
      maxRetryAttempts: 10,
    });
  });

  it('rejects simulated provider in staging and production', () => {
    for (const nodeEnv of ['staging', 'production']) {
      process.env.NODE_ENV = nodeEnv;
      process.env.PAYMENTS_PROVIDER = 'simulated';
      expect(() => paymentsConfig()).toThrow();
    }
  });

  it('rejects replay windows longer than 23 hours', () => {
    process.env.PAYMENTS_IDEMPOTENCY_REPLAY_WINDOW_MS = String(24 * 3_600_000);
    expect(() => paymentsConfig()).toThrow();
  });
});

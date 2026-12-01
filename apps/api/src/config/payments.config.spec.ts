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
      simulatedUrl: undefined,
      breakerFailureThreshold: 5,
      breakerOpenMs: 30_000,
      breakerHalfOpenMaxProbes: 1,
      reconciliationEnabled: false,
      reconciliationIntervalMs: 15_000,
      reconciliationBatchSize: 25,
      providerTimeoutMs: 10_000,
      claimLeaseMs: 30_000,
      idempotencyReplayWindowMs: 82_800_000,
      maxRetryAttempts: 10,
    });
  });

  it('rejects simulated provider or simulated URL in staging and production', () => {
    for (const nodeEnv of ['staging', 'production']) {
      process.env.NODE_ENV = nodeEnv;
      process.env.PAYMENTS_PROVIDER = 'simulated';
      expect(() => paymentsConfig()).toThrow();

      process.env.PAYMENTS_PROVIDER = 'disabled';
      process.env.PAYMENTS_SIMULATED_URL = 'http://127.0.0.1:4010';
      expect(() => paymentsConfig()).toThrow();
    }
  });

  it('requires PAYMENTS_SIMULATED_URL for simulated provider in development and rejects mismatched URL', () => {
    process.env.NODE_ENV = 'development';
    process.env.PAYMENTS_PROVIDER = 'simulated';
    delete process.env.PAYMENTS_SIMULATED_URL;
    expect(() => paymentsConfig()).toThrow();

    process.env.PAYMENTS_SIMULATED_URL = 'http://127.0.0.1:4010';
    expect(paymentsConfig()).toMatchObject({
      provider: 'simulated',
      simulatedUrl: 'http://127.0.0.1:4010',
    });

    process.env.PAYMENTS_PROVIDER = 'disabled';
    expect(() => paymentsConfig()).toThrow();
  });

  it('allows in-memory simulated provider in isolated test mode without PAYMENTS_SIMULATED_URL', () => {
    process.env.NODE_ENV = 'test';
    process.env.PAYMENTS_PROVIDER = 'simulated';
    delete process.env.PAYMENTS_SIMULATED_URL;

    expect(paymentsConfig()).toMatchObject({
      provider: 'simulated',
      simulatedUrl: undefined,
    });
  });

  it('rejects replay windows longer than 23 hours', () => {
    process.env.PAYMENTS_IDEMPOTENCY_REPLAY_WINDOW_MS = String(24 * 3_600_000);
    expect(() => paymentsConfig()).toThrow();
  });

  it('rejects live Stripe keys and validates stripe_test requirements fail-fast', () => {
    process.env.STRIPE_SECRET_KEY = 'sk_live_not_allowed';
    expect(() => paymentsConfig()).toThrow();

    process.env.PAYMENTS_PROVIDER = 'stripe_test';
    process.env.STRIPE_SECRET_KEY = 'sk_test_12345';
    delete process.env.STRIPE_WEBHOOK_SECRET;
    expect(() => paymentsConfig()).toThrow();

    process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_12345';
    delete process.env.STRIPE_ACCOUNT_ID;
    expect(() => paymentsConfig()).toThrow();

    process.env.STRIPE_ACCOUNT_ID = 'bad-account';
    expect(() => paymentsConfig()).toThrow();

    process.env.STRIPE_ACCOUNT_ID = 'acct_123ABC';
    expect(paymentsConfig()).toMatchObject({
      provider: 'stripe_test',
      stripeAccountId: 'acct_123ABC',
    });
  });
});

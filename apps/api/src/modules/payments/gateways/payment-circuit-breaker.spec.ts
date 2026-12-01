import { describe, expect, it } from 'vitest';
import { PaymentCircuitBreaker } from './payment-circuit-breaker.js';
import { PaymentGatewayError } from './payment-gateway.contract.js';

describe('PaymentCircuitBreaker', () => {
  it('opens after consecutive retryable availability failures and closes on half-open probe success', async () => {
    let nowMs = 1_000;
    const transitions: Array<{ from: string; to: string; reason: string }> = [];

    const breaker = new PaymentCircuitBreaker({
      failureThreshold: 3,
      openMs: 500,
      halfOpenMaxProbes: 1,
      now: () => nowMs,
      onTransition: (from, to, reason) =>
        transitions.push({ from, to, reason }),
    });

    for (let i = 0; i < 3; i++) {
      await expect(
        breaker.execute(() =>
          Promise.reject(
            new PaymentGatewayError('PROVIDER_UNAVAILABLE', true, false),
          ),
        ),
      ).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    }

    expect(breaker.getState()).toBe('open');
    expect(breaker.getOpenDelayMs()).toBe(500);
    await expect(
      breaker.execute(() => Promise.resolve('should_not_run')),
    ).rejects.toMatchObject({
      code: 'PROVIDER_CIRCUIT_OPEN',
      retryable: true,
      uncertain: false,
    });

    nowMs += 500;
    expect(breaker.getState()).toBe('half_open');
    expect(breaker.getOpenDelayMs()).toBeNull();

    await expect(
      breaker.execute(() => Promise.resolve('recovered')),
    ).resolves.toBe('recovered');
    expect(breaker.getState()).toBe('closed');
    expect(breaker.getOpenDelayMs()).toBeNull();
    expect(transitions).toEqual([
      { from: 'closed', to: 'open', reason: 'PROVIDER_UNAVAILABLE' },
      { from: 'open', to: 'half_open', reason: 'open_cooldown_elapsed' },
      {
        from: 'half_open',
        to: 'closed',
        reason: 'provider_call_succeeded',
      },
    ]);
  });

  it('re-opens immediately on failed half-open probe and never trips on non-retryable business errors', async () => {
    let nowMs = 10_000;
    const breaker = new PaymentCircuitBreaker({
      failureThreshold: 2,
      openMs: 300,
      halfOpenMaxProbes: 1,
      now: () => nowMs,
    });

    // Non-retryable errors must never open the circuit.
    for (let i = 0; i < 5; i++) {
      await expect(
        breaker.execute(() =>
          Promise.reject(
            new PaymentGatewayError('INTENT_ALREADY_CAPTURED', false, false),
          ),
        ),
      ).rejects.toMatchObject({ code: 'INTENT_ALREADY_CAPTURED' });
    }
    expect(breaker.getState()).toBe('closed');

    // Open with 2 retryable failures.
    for (let i = 0; i < 2; i++) {
      await expect(
        breaker.execute(() =>
          Promise.reject(
            new PaymentGatewayError('PROVIDER_TIMEOUT', true, true),
          ),
        ),
      ).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' });
    }
    expect(breaker.getState()).toBe('open');

    nowMs += 300;
    expect(breaker.getState()).toBe('half_open');
    await expect(
      breaker.execute(() =>
        Promise.reject(
          new PaymentGatewayError('PROVIDER_UNAVAILABLE', true, false),
        ),
      ),
    ).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(breaker.getState()).toBe('open');
  });

  it('bounds concurrent half-open probes to halfOpenMaxProbes', async () => {
    let nowMs = 20_000;
    const breaker = new PaymentCircuitBreaker({
      failureThreshold: 1,
      openMs: 200,
      halfOpenMaxProbes: 1,
      now: () => nowMs,
    });

    await expect(
      breaker.execute(() =>
        Promise.reject(
          new PaymentGatewayError('PROVIDER_UNAVAILABLE', true, false),
        ),
      ),
    ).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });

    nowMs += 200;
    expect(breaker.getState()).toBe('half_open');

    let resolveProbe!: (val: string) => void;
    const probePromise = breaker.execute(
      () =>
        new Promise<string>((resolve) => {
          resolveProbe = resolve;
        }),
    );

    expect(breaker.getOpenDelayMs()).toBeGreaterThan(0);
    await expect(
      breaker.execute(() => Promise.resolve('extra_probe')),
    ).rejects.toMatchObject({ code: 'PROVIDER_CIRCUIT_OPEN' });

    resolveProbe('ok');
    await expect(probePromise).resolves.toBe('ok');
    expect(breaker.getState()).toBe('closed');
  });

  it('ignores stale half-open probe results after state transition or reset', async () => {
    let nowMs = 30_000;
    const breaker = new PaymentCircuitBreaker({
      failureThreshold: 1,
      openMs: 200,
      halfOpenMaxProbes: 1,
      now: () => nowMs,
    });

    await expect(
      breaker.execute(() =>
        Promise.reject(
          new PaymentGatewayError('PROVIDER_UNAVAILABLE', true, false),
        ),
      ),
    ).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });

    nowMs += 200;
    expect(breaker.getState()).toBe('half_open');

    let resolveStale!: (val: string) => void;
    const stalePromise = breaker.execute(
      () =>
        new Promise<string>((resolve) => {
          resolveStale = resolve;
        }),
    );

    // Reset moves epoch forward and closes breaker; a subsequent failure opens it again.
    breaker.reset();
    await expect(
      breaker.execute(() =>
        Promise.reject(
          new PaymentGatewayError('PROVIDER_UNAVAILABLE', true, false),
        ),
      ),
    ).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(breaker.getState()).toBe('open');

    // Late resolution of the stale probe must NOT close the newly opened breaker.
    resolveStale('late_ok');
    await expect(stalePromise).resolves.toBe('late_ok');
    expect(breaker.getState()).toBe('open');
  });

  it('allows cancelling an admitted half-open probe without tripping or leaking slots', async () => {
    let nowMs = 40_000;
    const breaker = new PaymentCircuitBreaker({
      failureThreshold: 1,
      openMs: 200,
      halfOpenMaxProbes: 1,
      now: () => nowMs,
    });

    await expect(
      breaker.execute(() =>
        Promise.reject(
          new PaymentGatewayError('PROVIDER_UNAVAILABLE', true, false),
        ),
      ),
    ).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });

    nowMs += 200;
    expect(breaker.getState()).toBe('half_open');

    const first = breaker.acquireAdmission();
    expect(first.admitted).toBe(true);
    if (!first.admitted) throw new Error('Expected admission');

    // Probe slot is occupied.
    expect(breaker.acquireAdmission()).toMatchObject({ admitted: false });

    // Cancel releases the slot without transitioning state.
    first.cancel();
    expect(breaker.getState()).toBe('half_open');

    const second = breaker.acquireAdmission();
    expect(second.admitted).toBe(true);
    if (!second.admitted) throw new Error('Expected second admission');
    await expect(second.run(() => Promise.resolve('ok'))).resolves.toBe('ok');
    expect(breaker.getState()).toBe('closed');
  });
});

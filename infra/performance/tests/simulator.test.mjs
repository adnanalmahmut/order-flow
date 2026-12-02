import assert from 'node:assert/strict';
import test from 'node:test';
import { createSimulatorServer } from '../simulator/server.mjs';

test('simulator supports intent lifecycle, idempotency, capture, refund, latency, and identity-guarded reset', async () => {
  const sim = createSimulatorServer({
    identity: 'sim-unit-test',
    scope: 'sim_perf',
    latencyMs: 15,
    jitterMs: 0,
  });
  const { url } = await sim.start(0, '127.0.0.1');

  try {
    const start = Date.now();
    const createRes = await fetch(`${url}/v1/payment-intents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'simulated',
        providerScope: 'sim_perf',
        paymentId: 'pay-1',
        checkoutId: 'chk-1',
        customerUserId: 'cust-1',
        amountMinor: 2500,
        currency: 'USD',
        idempotencyKey: 'idem-create-1',
        requestFingerprint: 'fp-1',
      }),
    });
    const elapsed = Date.now() - start;
    assert.equal(createRes.status, 200);
    assert.ok(elapsed >= 10, `expected simulated delay >=10ms, got ${elapsed}`);
    const created = await createRes.json();
    assert.equal(created.collectionStatus, 'awaiting_payment');
    assert.ok(created.providerPaymentId.startsWith('pi_sim_'));

    // Idempotent replay returns same intent
    const replayRes = await fetch(`${url}/v1/payment-intents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'simulated',
        providerScope: 'sim_perf',
        paymentId: 'pay-1',
        checkoutId: 'chk-1',
        customerUserId: 'cust-1',
        amountMinor: 2500,
        currency: 'USD',
        idempotencyKey: 'idem-create-1',
        requestFingerprint: 'fp-1',
      }),
    });
    assert.equal(replayRes.status, 200);
    assert.equal((await replayRes.json()).providerPaymentId, created.providerPaymentId);

    // Mismatched payload with same idempotency key returns 422 conflict
    const conflictRes = await fetch(`${url}/v1/payment-intents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'simulated',
        providerScope: 'sim_perf',
        paymentId: 'pay-1',
        checkoutId: 'chk-1',
        customerUserId: 'cust-1',
        amountMinor: 9999,
        currency: 'USD',
        idempotencyKey: 'idem-create-1',
        requestFingerprint: 'fp-1',
      }),
    });
    assert.equal(conflictRes.status, 422);

    // Capture via correlation control endpoint
    const capRes = await fetch(`${url}/control/intents/capture-by-correlation`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ checkoutId: 'chk-1' }),
    });
    assert.equal(capRes.status, 200);
    const captured = await capRes.json();
    assert.equal(captured.collectionStatus, 'captured');
    assert.equal(captured.capturedAmountMinor, 2500);

    // Create compensating refund
    const refRes = await fetch(`${url}/v1/refunds`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'simulated',
        providerScope: 'sim_perf',
        paymentId: 'pay-1',
        checkoutId: 'chk-1',
        refundId: 'ref-1',
        providerPaymentId: created.providerPaymentId,
        amountMinor: 2500,
        currency: 'USD',
        reason: 'checkout_cancelled',
        idempotencyKey: 'idem-refund-1',
      }),
    });
    assert.equal(refRes.status, 200);
    assert.equal((await refRes.json()).status, 'succeeded');

    // Reset refuses mismatched identity
    const badReset = await fetch(`${url}/control/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedIdentity: 'wrong' }),
    });
    assert.equal(badReset.status, 409);

    // Reset succeeds with matching identity
    const okReset = await fetch(`${url}/control/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedIdentity: 'sim-unit-test' }),
    });
    assert.equal(okReset.status, 200);
    const stats = await (await fetch(`${url}/control/stats`)).json();
    assert.equal(stats.intentsCount, 0);
    assert.equal(stats.refundsCount, 0);
  } finally {
    await sim.close();
  }
});

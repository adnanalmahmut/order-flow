import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

test('simulator supports deterministic fault plans, barriers, attempt/mutation counters, full state, and durable file restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orderflow-sim-state-'));
  const stateFile = join(dir, 'state.json');
  const sim1 = createSimulatorServer({
    identity: 'sim-unit-chaos',
    scope: 'sim_perf',
    latencyMs: 0,
    jitterMs: 0,
    stateFile,
  });
  const { url } = await sim1.start(0, '127.0.0.1');

  try {
    // 1. Configure timeout_after fault on create_intent -> creates intent, returns 503 uncertain=true
    const planRes = await fetch(`${url}/control/faults`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        expectedIdentity: 'sim-unit-chaos',
        faults: [
          { route: 'create_intent', kind: 'timeout_after', times: 1 },
          { route: 'retrieve_intent', kind: 'unavailable', times: 1 },
        ],
      }),
    });
    assert.equal(planRes.status, 200);

    const payload = {
      provider: 'simulated',
      providerScope: 'sim_perf',
      paymentId: 'pay-ambig-1',
      checkoutId: 'chk-ambig-1',
      customerUserId: 'cust-1',
      amountMinor: 4200,
      currency: 'USD',
      idempotencyKey: 'orderflow:create_intent:pay-ambig-1',
    };

    const failFirst = await fetch(`${url}/v1/payment-intents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(failFirst.status, 503);
    const failBody = await failFirst.json();
    assert.equal(failBody.code, 'PROVIDER_TIMEOUT_AFTER');
    assert.equal(failBody.uncertain, true);

    // Retry reuses idempotency key without creating a duplicate mutation
    const replayOk = await fetch(`${url}/v1/payment-intents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(replayOk.status, 200);
    const intent = await replayOk.json();

    const stateRes = await (await fetch(`${url}/control/state`)).json();
    assert.equal(stateRes.intents.length, 1);
    assert.equal(stateRes.stats.calls.createIntent, 2);
    assert.equal(stateRes.stats.idempotentReplays.createIntent, 1);
    assert.equal(stateRes.stats.mutations.intentsCreated, 1);
    assert.equal(stateRes.stats.faultsInjected.timeout_after, 1);

    // Retrieve fault fires once cleanly then succeeds
    const retFail = await fetch(`${url}/v1/payment-intents/retrieve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'simulated',
        providerScope: 'sim_perf',
        providerPaymentId: intent.providerPaymentId,
      }),
    });
    assert.equal(retFail.status, 503);
    const retOk = await fetch(`${url}/v1/payment-intents/retrieve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'simulated',
        providerScope: 'sim_perf',
        providerPaymentId: intent.providerPaymentId,
      }),
    });
    assert.equal(retOk.status, 200);

    // 2. Deterministic barrier blocks until released
    const bRes = await fetch(`${url}/control/barriers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        expectedIdentity: 'sim-unit-chaos',
        id: 'hold-cancel',
        route: 'cancel_intent',
        phase: 'before',
      }),
    });
    assert.equal(bRes.status, 200);

    const cancelPromise = fetch(`${url}/v1/payment-intents/cancel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'simulated',
        providerScope: 'sim_perf',
        paymentId: 'pay-ambig-1',
        providerPaymentId: intent.providerPaymentId,
        idempotencyKey: 'orderflow:cancel_intent:pay-ambig-1',
      }),
    });

    // Poll until barrier has a waiting request
    let barriers = [];
    for (let i = 0; i < 20; i += 1) {
      barriers = (await (await fetch(`${url}/control/barriers`)).json()).barriers;
      if (barriers[0]?.waitingCount === 1) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(barriers[0]?.waitingCount, 1);

    const relRes = await fetch(`${url}/control/barriers/hold-cancel/release`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(relRes.status, 200);
    const cancelRes = await cancelPromise;
    assert.equal(cancelRes.status, 200);
    assert.equal((await cancelRes.json()).collectionStatus, 'cancelled');
  } finally {
    await sim1.close();
  }

  // 3. Reloading from SIM_STATE_FILE preserves intents, idempotency keys, and stats
  const sim2 = createSimulatorServer({
    identity: 'sim-unit-chaos',
    scope: 'sim_perf',
    stateFile,
  });
  const info2 = await sim2.start(0, '127.0.0.1');
  try {
    const state2 = await (await fetch(`${info2.url}/control/state`)).json();
    assert.equal(state2.intents.length, 1);
    assert.equal(state2.intents[0].collectionStatus, 'cancelled');
    assert.equal(state2.stats.mutations.intentsCreated, 1);
    assert.equal(state2.stats.mutations.intentsCancelled, 1);
  } finally {
    await sim2.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

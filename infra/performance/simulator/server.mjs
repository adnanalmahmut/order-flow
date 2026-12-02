import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SIMULATOR_SERVICE_NAME = 'orderflow-perf-payment-simulator';

const ROUTE_ALIASES = {
  '/v1/payment-intents': 'create_intent',
  '/v1/payment-intents/retrieve': 'retrieve_intent',
  '/v1/payment-intents/cancel': 'cancel_intent',
  '/v1/refunds': 'create_refund',
  '/v1/refunds/retrieve': 'retrieve_refund',
};

class SimulatorHttpError extends Error {
  constructor(status, code, retryable, uncertain, message = code) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.uncertain = uncertain;
  }
}

function hashPayload(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function normalizeRouteKey(route) {
  if (!route) return '*';
  return ROUTE_ALIASES[route] ?? route;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw.length > 0 ? JSON.parse(raw) : {});
      } catch (err) {
        reject(new SimulatorHttpError(400, 'INVALID_JSON', false, false, err.message));
      }
    });
    req.on('error', reject);
  });
}

function writeJson(res, status, body) {
  if (res.writableEnded || res.destroyed) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function toPaymentObservation(rec) {
  const terminal =
    rec.collectionStatus === 'captured' || rec.collectionStatus === 'cancelled';
  const observedAt =
    rec.observedAt instanceof Date
      ? rec.observedAt.toISOString()
      : new Date(rec.observedAt).toISOString();
  return {
    provider: 'simulated',
    providerScope: rec.providerScope,
    providerPaymentId: rec.providerPaymentId,
    collectionStatus: rec.collectionStatus,
    amountMinor: rec.amountMinor,
    capturedAmountMinor: rec.capturedAmountMinor,
    currency: rec.currency,
    paymentMethodType: rec.paymentMethodType,
    captureMethod: rec.captureMethod,
    liveMode: rec.liveMode,
    correlationPaymentId: rec.correlationPaymentId,
    correlationCheckoutId: rec.correlationCheckoutId,
    observedAt,
    clientSecret: terminal ? null : rec.clientSecret,
    lastErrorCode: rec.lastErrorCode,
  };
}

function toRefundObservation(rec) {
  const observedAt =
    rec.observedAt instanceof Date
      ? rec.observedAt.toISOString()
      : new Date(rec.observedAt).toISOString();
  return {
    provider: 'simulated',
    providerScope: rec.providerScope,
    providerRefundId: rec.providerRefundId,
    providerPaymentId: rec.providerPaymentId,
    status: rec.status,
    amountMinor: rec.amountMinor,
    currency: rec.currency,
    liveMode: rec.liveMode,
    correlationPaymentId: rec.correlationPaymentId,
    correlationRefundId: rec.correlationRefundId,
    correlationCheckoutId: rec.correlationCheckoutId,
    compensationReason: rec.compensationReason,
    observedAt,
    failureCode: rec.failureCode,
  };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createSimulatorServer(options = {}) {
  const stateFile =
    options.stateFile ??
    (process.env.SIM_STATE_FILE ? process.env.SIM_STATE_FILE : null);

  const state = {
    identity: options.identity ?? process.env.SIM_IDENTITY ?? 'orderflow-perf-sim-v1',
    scope: options.scope ?? process.env.SIM_SCOPE ?? 'sim_perf',
    latencyMs: Math.max(0, Number(options.latencyMs ?? process.env.SIM_LATENCY_MS ?? 0)),
    jitterMs: Math.max(0, Number(options.jitterMs ?? process.env.SIM_JITTER_MS ?? 0)),
    intents: new Map(),
    intentByPaymentId: new Map(),
    intentByCheckoutId: new Map(),
    refunds: new Map(),
    idempotencyCache: new Map(),
    calls: {
      createIntent: 0,
      retrieveIntent: 0,
      cancelIntent: 0,
      createRefund: 0,
      retrieveRefund: 0,
    },
    idempotentReplays: {
      createIntent: 0,
      cancelIntent: 0,
      createRefund: 0,
    },
    mutations: {
      intentsCreated: 0,
      intentsCaptured: 0,
      intentsCancelled: 0,
      refundsCreated: 0,
    },
    faultsInjected: {},
    faultPlans: [],
    barriers: new Map(),
  };

  function persistState() {
    if (!stateFile) return;
    mkdirSync(dirname(stateFile), { recursive: true });
    const snapshot = {
      identity: state.identity,
      scope: state.scope,
      intents: Array.from(state.intents.values()).map((r) => ({
        ...r,
        observedAt:
          r.observedAt instanceof Date ? r.observedAt.toISOString() : r.observedAt,
      })),
      refunds: Array.from(state.refunds.values()).map((r) => ({
        ...r,
        observedAt:
          r.observedAt instanceof Date ? r.observedAt.toISOString() : r.observedAt,
      })),
      idempotencyCache: Array.from(state.idempotencyCache.entries()).map(
        ([key, entry]) => ({
          key,
          fingerprint: entry.fingerprint,
          kind: entry.kind,
          targetId: entry.targetId,
        }),
      ),
      calls: { ...state.calls },
      idempotentReplays: { ...state.idempotentReplays },
      mutations: { ...state.mutations },
      faultsInjected: { ...state.faultsInjected },
    };
    const tmpPath = `${stateFile}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmpPath, JSON.stringify(snapshot), 'utf8');
    renameSync(tmpPath, stateFile);
  }

  function loadPersistedState() {
    if (!stateFile || !existsSync(stateFile)) return;
    try {
      const raw = JSON.parse(readFileSync(stateFile, 'utf8'));
      if (raw.scope && raw.scope !== state.scope) return;
      for (const rec of raw.intents ?? []) {
        const hydrated = { ...rec, observedAt: new Date(rec.observedAt) };
        state.intents.set(hydrated.providerPaymentId, hydrated);
        if (hydrated.correlationPaymentId) {
          state.intentByPaymentId.set(hydrated.correlationPaymentId, hydrated);
        }
        if (hydrated.correlationCheckoutId) {
          state.intentByCheckoutId.set(hydrated.correlationCheckoutId, hydrated);
        }
      }
      for (const rec of raw.refunds ?? []) {
        const hydrated = { ...rec, observedAt: new Date(rec.observedAt) };
        state.refunds.set(hydrated.providerRefundId, hydrated);
      }
      for (const entry of raw.idempotencyCache ?? []) {
        const value =
          entry.kind === 'refund'
            ? state.refunds.get(entry.targetId)
            : state.intents.get(entry.targetId);
        if (value) {
          state.idempotencyCache.set(entry.key, {
            fingerprint: entry.fingerprint,
            kind: entry.kind,
            targetId: entry.targetId,
            value,
          });
        }
      }
      if (raw.calls) Object.assign(state.calls, raw.calls);
      if (raw.idempotentReplays) {
        Object.assign(state.idempotentReplays, raw.idempotentReplays);
      }
      if (raw.mutations) Object.assign(state.mutations, raw.mutations);
      if (raw.faultsInjected) Object.assign(state.faultsInjected, raw.faultsInjected);
    } catch {
      // Ignore corrupt/incomplete state file on startup.
    }
  }

  loadPersistedState();

  function assertIdentityHeaderOrBody(expectedIdentity) {
    if (expectedIdentity !== state.identity) {
      throw new SimulatorHttpError(
        409,
        'SIMULATOR_IDENTITY_MISMATCH',
        false,
        false,
        `Simulator identity mismatch: expected "${expectedIdentity}", actual "${state.identity}"`,
      );
    }
  }

  function assertGatewayScope(body) {
    if (body.provider !== 'simulated' || body.providerScope !== state.scope) {
      throw new SimulatorHttpError(
        422,
        'PAYMENT_PROVIDER_SCOPE_MISMATCH',
        false,
        false,
      );
    }
  }

  function requireIntent(providerPaymentId) {
    const rec = state.intents.get(providerPaymentId);
    if (!rec) {
      throw new SimulatorHttpError(422, 'PROVIDER_OBJECT_NOT_FOUND', false, false);
    }
    return rec;
  }

  function requireRefund(providerRefundId) {
    const rec = state.refunds.get(providerRefundId);
    if (!rec) {
      throw new SimulatorHttpError(422, 'PROVIDER_OBJECT_NOT_FOUND', false, false);
    }
    return rec;
  }

  function releaseAllBarriers() {
    for (const barrier of state.barriers.values()) {
      for (const waiter of barrier.waiters) {
        clearTimeout(waiter.timer);
        waiter.resolve();
      }
    }
    state.barriers.clear();
  }

  function getStats() {
    return {
      intentsCount: state.intents.size,
      refundsCount: state.refunds.size,
      idempotencyCacheSize: state.idempotencyCache.size,
      calls: { ...state.calls },
      idempotentReplays: { ...state.idempotentReplays },
      mutations: { ...state.mutations },
      faultsInjected: { ...state.faultsInjected },
      activeFaultPlansCount: state.faultPlans.length,
      barriersCount: state.barriers.size,
      latencyMs: state.latencyMs,
      jitterMs: state.jitterMs,
    };
  }

  function getFullState() {
    return {
      service: SIMULATOR_SERVICE_NAME,
      identity: state.identity,
      scope: state.scope,
      stats: getStats(),
      intents: Array.from(state.intents.values()).map((r) => toPaymentObservation(r)),
      refunds: Array.from(state.refunds.values()).map((r) => toRefundObservation(r)),
      idempotencyKeys: Array.from(state.idempotencyCache.entries()).map(
        ([key, entry]) => ({
          key,
          kind: entry.kind,
          targetId: entry.targetId,
        }),
      ),
      activeFaultPlans: state.faultPlans.map((p) => ({ ...p })),
      barriers: Array.from(state.barriers.values()).map((b) => ({
        id: b.id,
        route: b.route,
        phase: b.phase,
        waitingCount: b.waiters.length,
        released: b.released,
      })),
    };
  }

  function reset() {
    releaseAllBarriers();
    state.faultPlans.length = 0;
    state.intents.clear();
    state.intentByPaymentId.clear();
    state.intentByCheckoutId.clear();
    state.refunds.clear();
    state.idempotencyCache.clear();
    state.calls.createIntent = 0;
    state.calls.retrieveIntent = 0;
    state.calls.cancelIntent = 0;
    state.calls.createRefund = 0;
    state.calls.retrieveRefund = 0;
    state.idempotentReplays.createIntent = 0;
    state.idempotentReplays.cancelIntent = 0;
    state.idempotentReplays.createRefund = 0;
    state.mutations.intentsCreated = 0;
    state.mutations.intentsCaptured = 0;
    state.mutations.intentsCancelled = 0;
    state.mutations.refundsCreated = 0;
    state.faultsInjected = {};
    persistState();
  }

  function captureIntentRecord(rec, overrides = {}) {
    if (rec.collectionStatus !== 'captured') {
      state.mutations.intentsCaptured += 1;
    }
    rec.collectionStatus = 'captured';
    rec.amountMinor = overrides.amountMinor ?? rec.amountMinor;
    rec.capturedAmountMinor = overrides.capturedAmountMinor ?? rec.amountMinor;
    rec.lastErrorCode = null;
    rec.observedAt = new Date();
    persistState();
    return toPaymentObservation(rec);
  }

  async function applySimulatedLatency() {
    if (state.latencyMs <= 0 && state.jitterMs <= 0) return;
    const jitter =
      state.jitterMs > 0 ? Math.floor(Math.random() * (state.jitterMs + 1)) : 0;
    const waitMs = state.latencyMs + jitter;
    if (waitMs > 0) await delay(waitMs);
  }

  function consumeMatchingFault(routeKey, phases) {
    const idx = state.faultPlans.findIndex(
      (p) =>
        (p.route === '*' || p.route === routeKey) && phases.includes(p.phase),
    );
    if (idx === -1) return null;
    const plan = state.faultPlans[idx];
    if (plan.remaining !== 'always') {
      plan.remaining -= 1;
      if (plan.remaining <= 0) {
        state.faultPlans.splice(idx, 1);
      }
    }
    state.faultsInjected[plan.kind] = (state.faultsInjected[plan.kind] ?? 0) + 1;
    return plan;
  }

  async function awaitMatchingBarriers(routeKey, phase) {
    const matching = Array.from(state.barriers.values()).filter(
      (b) => !b.released && (b.route === '*' || b.route === routeKey) && b.phase === phase,
    );
    if (matching.length === 0) return;
    for (const barrier of matching) {
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          resolve();
        }, barrier.timeoutMs);
        timer.unref?.();
        barrier.waiters.push({ resolve, timer });
      });
    }
  }

  async function applyFaultAction(fault, req, res) {
    if (fault.delayMs > 0) {
      await delay(fault.delayMs);
    }
    if (fault.kind === 'drop_before' || fault.kind === 'drop_after') {
      req.socket?.destroy();
      res.destroy();
      return 'destroyed';
    }
    if (fault.kind === 'delayed_result') {
      return 'continue';
    }
    if (fault.kind === 'timeout_after') {
      throw new SimulatorHttpError(
        fault.status ?? 503,
        fault.code ?? 'PROVIDER_TIMEOUT_AFTER',
        fault.retryable ?? true,
        fault.uncertain ?? true,
      );
    }
    if (fault.kind === 'timeout_before') {
      throw new SimulatorHttpError(
        fault.status ?? 503,
        fault.code ?? 'PROVIDER_TIMEOUT',
        fault.retryable ?? true,
        fault.uncertain ?? true,
      );
    }
    if (fault.kind === 'terminal_error') {
      throw new SimulatorHttpError(
        fault.status ?? 422,
        fault.code ?? 'PROVIDER_TERMINAL_ERROR',
        false,
        false,
      );
    }
    throw new SimulatorHttpError(
      fault.status ?? 503,
      fault.code ?? 'PROVIDER_UNAVAILABLE',
      fault.retryable ?? true,
      fault.uncertain ?? false,
    );
  }

  async function handleGatewayRoute(path, body, req, res) {
    assertGatewayScope(body);
    const routeKey = normalizeRouteKey(path);
    await applySimulatedLatency();
    await awaitMatchingBarriers(routeKey, 'before');

    const preFault = consumeMatchingFault(routeKey, ['before']);
    if (preFault) {
      const outcome = await applyFaultAction(preFault, req, res);
      if (outcome === 'destroyed') return { destroyed: true };
    }

    let result;
    switch (path) {
      case '/v1/payment-intents': {
        state.calls.createIntent += 1;
        const fp = hashPayload({
          op: 'create_intent',
          paymentId: body.paymentId,
          checkoutId: body.checkoutId,
          customerUserId: body.customerUserId,
          amountMinor: body.amountMinor,
          currency: body.currency,
        });
        const cached = state.idempotencyCache.get(body.idempotencyKey);
        let rec;
        if (cached) {
          if (cached.fingerprint !== fp) {
            throw new SimulatorHttpError(422, 'IDEMPOTENCY_CONFLICT', false, false);
          }
          rec = cached.value;
          state.idempotentReplays.createIntent += 1;
        } else {
          const providerPaymentId = `pi_sim_${randomUUID()}`;
          rec = {
            providerScope: state.scope,
            providerPaymentId,
            collectionStatus: 'awaiting_payment',
            amountMinor: body.amountMinor,
            capturedAmountMinor: null,
            currency: 'usd',
            paymentMethodType: 'card',
            captureMethod: 'automatic',
            liveMode: false,
            correlationPaymentId: body.paymentId ?? null,
            correlationCheckoutId: body.checkoutId ?? null,
            clientSecret: `cs_sim_${providerPaymentId}_${randomUUID()}`,
            lastErrorCode: null,
            observedAt: new Date(),
          };
          state.intents.set(providerPaymentId, rec);
          state.mutations.intentsCreated += 1;
          if (rec.correlationPaymentId) {
            state.intentByPaymentId.set(rec.correlationPaymentId, rec);
          }
          if (rec.correlationCheckoutId) {
            state.intentByCheckoutId.set(rec.correlationCheckoutId, rec);
          }
          state.idempotencyCache.set(body.idempotencyKey, {
            fingerprint: fp,
            kind: 'intent',
            targetId: providerPaymentId,
            value: rec,
          });
        }
        persistState();
        result = toPaymentObservation(rec);
        break;
      }

      case '/v1/payment-intents/retrieve': {
        state.calls.retrieveIntent += 1;
        result = toPaymentObservation(requireIntent(body.providerPaymentId));
        break;
      }

      case '/v1/payment-intents/cancel': {
        state.calls.cancelIntent += 1;
        const fp = hashPayload({
          op: 'cancel_intent',
          paymentId: body.paymentId,
          providerPaymentId: body.providerPaymentId,
        });
        const cached = state.idempotencyCache.get(body.idempotencyKey);
        let rec;
        if (cached) {
          if (cached.fingerprint !== fp) {
            throw new SimulatorHttpError(422, 'IDEMPOTENCY_CONFLICT', false, false);
          }
          rec = cached.value;
          state.idempotentReplays.cancelIntent += 1;
        } else {
          rec = requireIntent(body.providerPaymentId);
          if (rec.collectionStatus === 'captured') {
            throw new SimulatorHttpError(422, 'INTENT_ALREADY_CAPTURED', false, false);
          }
          if (rec.collectionStatus !== 'cancelled') {
            rec.collectionStatus = 'cancelled';
            rec.observedAt = new Date();
            state.mutations.intentsCancelled += 1;
          }
          state.idempotencyCache.set(body.idempotencyKey, {
            fingerprint: fp,
            kind: 'intent',
            targetId: rec.providerPaymentId,
            value: rec,
          });
        }
        persistState();
        result = toPaymentObservation(rec);
        break;
      }

      case '/v1/refunds': {
        state.calls.createRefund += 1;
        const fp = hashPayload({
          op: 'create_refund',
          paymentId: body.paymentId,
          refundId: body.refundId,
          providerPaymentId: body.providerPaymentId,
          amountMinor: body.amountMinor,
          currency: body.currency,
        });
        const cached = state.idempotencyCache.get(body.idempotencyKey);
        let rec;
        if (cached) {
          if (cached.fingerprint !== fp) {
            throw new SimulatorHttpError(422, 'IDEMPOTENCY_CONFLICT', false, false);
          }
          rec = cached.value;
          state.idempotentReplays.createRefund += 1;
        } else {
          const intent = requireIntent(body.providerPaymentId);
          if (intent.collectionStatus !== 'captured') {
            throw new SimulatorHttpError(422, 'INTENT_NOT_CAPTURED', false, false);
          }
          const providerRefundId = `re_sim_${randomUUID()}`;
          rec = {
            providerScope: state.scope,
            providerRefundId,
            providerPaymentId: body.providerPaymentId,
            status: 'succeeded',
            amountMinor: body.amountMinor,
            currency: 'usd',
            liveMode: false,
            correlationPaymentId: body.paymentId ?? null,
            correlationRefundId: body.refundId ?? null,
            correlationCheckoutId: body.checkoutId ?? null,
            compensationReason: body.reason ?? null,
            failureCode: null,
            observedAt: new Date(),
          };
          state.refunds.set(providerRefundId, rec);
          state.mutations.refundsCreated += 1;
          state.idempotencyCache.set(body.idempotencyKey, {
            fingerprint: fp,
            kind: 'refund',
            targetId: providerRefundId,
            value: rec,
          });
        }
        persistState();
        result = toRefundObservation(rec);
        break;
      }

      case '/v1/refunds/retrieve': {
        state.calls.retrieveRefund += 1;
        result = toRefundObservation(requireRefund(body.providerRefundId));
        break;
      }

      default:
        throw new SimulatorHttpError(404, 'PROVIDER_OBJECT_NOT_FOUND', false, false);
    }

    await awaitMatchingBarriers(routeKey, 'after');
    const postFault = consumeMatchingFault(routeKey, ['after']);
    if (postFault) {
      const outcome = await applyFaultAction(postFault, req, res);
      if (outcome === 'destroyed') return { destroyed: true };
    }

    return { destroyed: false, body: result };
  }

  async function handleControlRoute(method, path, body) {
    if (method === 'GET' && path === '/control/identity') {
      return {
        service: SIMULATOR_SERVICE_NAME,
        identity: state.identity,
        scope: state.scope,
        latencyMs: state.latencyMs,
        jitterMs: state.jitterMs,
        stats: getStats(),
      };
    }

    if (method === 'GET' && path === '/control/stats') {
      return getStats();
    }

    if (method === 'GET' && path === '/control/state') {
      return getFullState();
    }

    if (method === 'GET' && path === '/control/barriers') {
      return {
        barriers: Array.from(state.barriers.values()).map((b) => ({
          id: b.id,
          route: b.route,
          phase: b.phase,
          waitingCount: b.waiters.length,
          released: b.released,
        })),
      };
    }

    if (method !== 'POST') {
      throw new SimulatorHttpError(405, 'METHOD_NOT_ALLOWED', false, false);
    }

    if (path === '/control/config') {
      assertIdentityHeaderOrBody(body.expectedIdentity);
      if (body.latencyMs !== undefined) {
        const next = Number(body.latencyMs);
        if (!Number.isFinite(next) || next < 0 || next > 30_000) {
          throw new SimulatorHttpError(400, 'INVALID_LATENCY_MS', false, false);
        }
        state.latencyMs = next;
      }
      if (body.jitterMs !== undefined) {
        const next = Number(body.jitterMs);
        if (!Number.isFinite(next) || next < 0 || next > 30_000) {
          throw new SimulatorHttpError(400, 'INVALID_JITTER_MS', false, false);
        }
        state.jitterMs = next;
      }
      return { ok: true, latencyMs: state.latencyMs, jitterMs: state.jitterMs };
    }

    if (path === '/control/faults') {
      assertIdentityHeaderOrBody(body.expectedIdentity);
      if (body.replace === true) {
        state.faultPlans.length = 0;
      }
      const list = Array.isArray(body.faults) ? body.faults : [body];
      for (const item of list) {
        const kind = String(item.kind ?? 'unavailable');
        const phase =
          item.phase ??
          (kind === 'timeout_after' || kind === 'drop_after' ? 'after' : 'before');
        const remaining =
          item.times === 'always' || item.times === null
            ? 'always'
            : Math.max(1, Number(item.times ?? 1));
        state.faultPlans.push({
          id: item.id ?? randomUUID(),
          route: normalizeRouteKey(item.route ?? '*'),
          phase,
          kind,
          status: item.status !== undefined ? Number(item.status) : undefined,
          code: item.code,
          retryable: item.retryable,
          uncertain: item.uncertain,
          delayMs: Math.max(0, Number(item.delayMs ?? 0)),
          remaining,
        });
      }
      return { ok: true, activeFaultPlansCount: state.faultPlans.length };
    }

    if (path === '/control/faults/clear') {
      assertIdentityHeaderOrBody(body.expectedIdentity);
      state.faultPlans.length = 0;
      return { ok: true };
    }

    if (path === '/control/barriers') {
      assertIdentityHeaderOrBody(body.expectedIdentity);
      const id = String(body.id ?? randomUUID());
      const barrier = {
        id,
        route: normalizeRouteKey(body.route ?? '*'),
        phase: body.phase === 'after' ? 'after' : 'before',
        timeoutMs: Math.max(100, Math.min(Number(body.timeoutMs ?? 15_000), 60_000)),
        released: false,
        waiters: [],
      };
      state.barriers.set(id, barrier);
      return { ok: true, id, route: barrier.route, phase: barrier.phase };
    }

    const releaseMatch = path.match(/^\/control\/barriers\/([^/]+)\/release$/);
    if (releaseMatch) {
      const id = decodeURIComponent(releaseMatch[1]);
      const barrier = state.barriers.get(id);
      if (!barrier) {
        throw new SimulatorHttpError(404, 'BARRIER_NOT_FOUND', false, false);
      }
      barrier.released = true;
      for (const waiter of barrier.waiters) {
        clearTimeout(waiter.timer);
        waiter.resolve();
      }
      const releasedWaiters = barrier.waiters.length;
      barrier.waiters.length = 0;
      state.barriers.delete(id);
      return { ok: true, id, releasedWaiters };
    }

    if (path === '/control/reset') {
      assertIdentityHeaderOrBody(body.expectedIdentity);
      reset();
      return { ok: true, stats: getStats() };
    }

    if (path === '/control/intents/capture-by-correlation') {
      const rec = body.paymentId
        ? state.intentByPaymentId.get(body.paymentId)
        : body.checkoutId
          ? state.intentByCheckoutId.get(body.checkoutId)
          : null;
      if (!rec) {
        throw new SimulatorHttpError(404, 'INTENT_NOT_FOUND', false, false);
      }
      return captureIntentRecord(rec, body);
    }

    const intentMatch = path.match(/^\/control\/intents\/([^/]+)\/(capture|cancel|decline)$/);
    if (intentMatch) {
      const providerPaymentId = decodeURIComponent(intentMatch[1]);
      const action = intentMatch[2];
      const rec = state.intents.get(providerPaymentId);
      if (!rec) {
        throw new SimulatorHttpError(404, 'INTENT_NOT_FOUND', false, false);
      }
      if (action === 'capture') {
        return captureIntentRecord(rec, body);
      }
      if (action === 'cancel') {
        if (rec.collectionStatus !== 'cancelled') {
          state.mutations.intentsCancelled += 1;
        }
        rec.collectionStatus = 'cancelled';
        rec.lastErrorCode = null;
        rec.observedAt = new Date();
        persistState();
        return toPaymentObservation(rec);
      }
      rec.collectionStatus = 'awaiting_payment';
      rec.lastErrorCode = typeof body.errorCode === 'string' ? body.errorCode : 'card_declined';
      rec.observedAt = new Date();
      persistState();
      return toPaymentObservation(rec);
    }

    const refundMatch = path.match(/^\/control\/refunds\/([^/]+)\/status$/);
    if (refundMatch) {
      const providerRefundId = decodeURIComponent(refundMatch[1]);
      const rec = state.refunds.get(providerRefundId);
      if (!rec) {
        throw new SimulatorHttpError(404, 'REFUND_NOT_FOUND', false, false);
      }
      if (!['requested', 'processing', 'succeeded', 'failed'].includes(body.status)) {
        throw new SimulatorHttpError(400, 'INVALID_REFUND_STATUS', false, false);
      }
      rec.status = body.status;
      rec.failureCode =
        body.failureCode !== undefined
          ? body.failureCode
          : body.status === 'failed'
            ? 'refund_failed'
            : null;
      rec.observedAt = new Date();
      persistState();
      return toRefundObservation(rec);
    }

    throw new SimulatorHttpError(404, 'CONTROL_ROUTE_NOT_FOUND', false, false);
  }

  const server = createServer(async (req, res) => {
    try {
      const urlPath = (req.url ?? '/').split('?')[0] ?? '/';
      if (req.method === 'GET' && urlPath === '/health') {
        writeJson(res, 200, {
          ok: true,
          service: SIMULATOR_SERVICE_NAME,
          identity: state.identity,
          scope: state.scope,
        });
        return;
      }

      if (urlPath.startsWith('/control/')) {
        const body = req.method === 'POST' ? await readJsonBody(req) : {};
        const result = await handleControlRoute(req.method, urlPath, body);
        writeJson(res, 200, result);
        return;
      }

      if (req.method !== 'POST') {
        writeJson(res, 405, {
          code: 'METHOD_NOT_ALLOWED',
          retryable: false,
          uncertain: false,
        });
        return;
      }

      const body = await readJsonBody(req);
      const outcome = await handleGatewayRoute(urlPath, body, req, res);
      if (!outcome.destroyed) {
        writeJson(res, 200, outcome.body);
      }
    } catch (error) {
      if (res.destroyed || res.writableEnded) return;
      if (error instanceof SimulatorHttpError) {
        writeJson(res, error.status, {
          code: error.code,
          retryable: error.retryable,
          uncertain: error.uncertain,
          message: error.message,
        });
        return;
      }
      writeJson(res, 500, {
        code: 'PROVIDER_UNEXPECTED_ERROR',
        retryable: true,
        uncertain: true,
        message: error instanceof Error ? error.message : 'unknown_error',
      });
    }
  });

  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  return {
    server,
    state,
    getStats,
    getFullState,
    reset,
    start(port = Number(process.env.SIM_PORT ?? 4195), host = process.env.SIM_HOST ?? '127.0.0.1') {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          const addr = server.address();
          resolve({
            host,
            port: typeof addr === 'object' && addr ? addr.port : port,
            url: `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${typeof addr === 'object' && addr ? addr.port : port}`,
          });
        });
      });
    },
    close() {
      releaseAllBarriers();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const instance = createSimulatorServer();
  const info = await instance.start();
  console.log(
    JSON.stringify({
      event: 'perf_payment_simulator_started',
      url: info.url,
      identity: instance.state.identity,
      scope: instance.state.scope,
      latencyMs: instance.state.latencyMs,
      jitterMs: instance.state.jitterMs,
      stateFile: process.env.SIM_STATE_FILE ?? null,
    }),
  );

  const shutdown = () => {
    void instance.close().then(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

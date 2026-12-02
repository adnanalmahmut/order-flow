import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

export const SIMULATOR_SERVICE_NAME = 'orderflow-perf-payment-simulator';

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
    observedAt: rec.observedAt.toISOString(),
    clientSecret: terminal ? null : rec.clientSecret,
    lastErrorCode: rec.lastErrorCode,
  };
}

function toRefundObservation(rec) {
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
    observedAt: rec.observedAt.toISOString(),
    failureCode: rec.failureCode,
  };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createSimulatorServer(options = {}) {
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
  };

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

  function getStats() {
    return {
      intentsCount: state.intents.size,
      refundsCount: state.refunds.size,
      idempotencyCacheSize: state.idempotencyCache.size,
      calls: { ...state.calls },
      latencyMs: state.latencyMs,
      jitterMs: state.jitterMs,
    };
  }

  function reset() {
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
  }

  function captureIntentRecord(rec, overrides = {}) {
    rec.collectionStatus = 'captured';
    rec.amountMinor = overrides.amountMinor ?? rec.amountMinor;
    rec.capturedAmountMinor = overrides.capturedAmountMinor ?? rec.amountMinor;
    rec.lastErrorCode = null;
    rec.observedAt = new Date();
    return toPaymentObservation(rec);
  }

  async function applySimulatedLatency() {
    if (state.latencyMs <= 0 && state.jitterMs <= 0) return;
    const jitter =
      state.jitterMs > 0 ? Math.floor(Math.random() * (state.jitterMs + 1)) : 0;
    const waitMs = state.latencyMs + jitter;
    if (waitMs > 0) await delay(waitMs);
  }

  async function handleGatewayRoute(path, body) {
    assertGatewayScope(body);
    await applySimulatedLatency();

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
          if (rec.correlationPaymentId) {
            state.intentByPaymentId.set(rec.correlationPaymentId, rec);
          }
          if (rec.correlationCheckoutId) {
            state.intentByCheckoutId.set(rec.correlationCheckoutId, rec);
          }
          state.idempotencyCache.set(body.idempotencyKey, {
            fingerprint: fp,
            value: rec,
          });
        }
        return toPaymentObservation(rec);
      }

      case '/v1/payment-intents/retrieve': {
        state.calls.retrieveIntent += 1;
        return toPaymentObservation(requireIntent(body.providerPaymentId));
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
        } else {
          rec = requireIntent(body.providerPaymentId);
          if (rec.collectionStatus === 'captured') {
            throw new SimulatorHttpError(422, 'INTENT_ALREADY_CAPTURED', false, false);
          }
          if (rec.collectionStatus !== 'cancelled') {
            rec.collectionStatus = 'cancelled';
            rec.observedAt = new Date();
          }
          state.idempotencyCache.set(body.idempotencyKey, {
            fingerprint: fp,
            value: rec,
          });
        }
        return toPaymentObservation(rec);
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
          state.idempotencyCache.set(body.idempotencyKey, {
            fingerprint: fp,
            value: rec,
          });
        }
        return toRefundObservation(rec);
      }

      case '/v1/refunds/retrieve': {
        state.calls.retrieveRefund += 1;
        return toRefundObservation(requireRefund(body.providerRefundId));
      }

      default:
        throw new SimulatorHttpError(404, 'PROVIDER_OBJECT_NOT_FOUND', false, false);
    }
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
        rec.collectionStatus = 'cancelled';
        rec.lastErrorCode = null;
        rec.observedAt = new Date();
        return toPaymentObservation(rec);
      }
      rec.collectionStatus = 'awaiting_payment';
      rec.lastErrorCode = typeof body.errorCode === 'string' ? body.errorCode : 'card_declined';
      rec.observedAt = new Date();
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
      const result = await handleGatewayRoute(urlPath, body);
      writeJson(res, 200, result);
    } catch (error) {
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
    }),
  );

  const shutdown = () => {
    void instance.close().then(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

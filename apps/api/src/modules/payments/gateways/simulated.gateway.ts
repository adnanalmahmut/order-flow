import { createHash, randomUUID } from 'node:crypto';
import type {
  PaymentCollectionStatus,
  PaymentProvider,
  PaymentProviderEventObjectType,
  PaymentRefundStatus,
} from '../payments.contract.js';
import {
  assertGatewayIdentity,
  type CancelPaymentIntentInput,
  type CreateCompensatingRefundInput,
  type CreatePaymentIntentInput,
  type GatewayPaymentObservation,
  type GatewayRefundObservation,
  type PaymentGateway,
  PaymentGatewayError,
  type RetrievePaymentIntentInput,
  type RetrieveRefundInput,
} from './payment-gateway.contract.js';

export const SIMULATED_GATEWAY_STORE = Symbol('SIMULATED_GATEWAY_STORE');

export type SimulatedFailureMode =
  'timeout_before' | 'timeout_after' | 'unavailable' | 'terminal_error';

interface SimulatedIntentRecord {
  providerScope: string;
  providerPaymentId: string;
  collectionStatus: Exclude<PaymentCollectionStatus, 'provisioning'>;
  amountMinor: number;
  capturedAmountMinor: number | null;
  currency: string;
  paymentMethodType: string | null;
  captureMethod: string | null;
  liveMode: boolean;
  correlationPaymentId: string | null;
  correlationCheckoutId: string | null;
  clientSecret: string;
  lastErrorCode: string | null;
  observedAt: Date;
}

interface SimulatedRefundRecord {
  providerScope: string;
  providerRefundId: string;
  providerPaymentId: string;
  status: PaymentRefundStatus;
  amountMinor: number;
  currency: string;
  liveMode: boolean;
  correlationPaymentId: string | null;
  correlationRefundId: string | null;
  correlationCheckoutId: string | null;
  compensationReason: string | null;
  failureCode: string | null;
  observedAt: Date;
}

export interface SimulatedNormalizedEvent {
  provider: PaymentProvider;
  providerScope: string;
  providerEventId: string;
  eventType: string;
  providerObjectType: PaymentProviderEventObjectType;
  providerObjectId: string;
  correlationPaymentId: string | null;
  correlationCheckoutId: string | null;
  paymentObservation?: GatewayPaymentObservation;
  refundObservation?: GatewayRefundObservation;
}

function hashPayload(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/**
 * In-memory provider fixture whose state survives database rollbacks and Nest container restarts.
 */
export class SimulatedGatewayStore {
  readonly provider: PaymentProvider = 'simulated';
  readonly intents = new Map<string, SimulatedIntentRecord>();
  readonly refunds = new Map<string, SimulatedRefundRecord>();
  readonly idempotencyCache = new Map<
    string,
    { fingerprint: string; value: unknown }
  >();
  readonly nextCreateIntentFailures: SimulatedFailureMode[] = [];
  readonly nextCancelIntentFailures: SimulatedFailureMode[] = [];
  readonly nextCreateRefundFailures: SimulatedFailureMode[] = [];
  readonly nextRetrieveIntentFailures: SimulatedFailureMode[] = [];
  readonly nextRetrieveRefundFailures: SimulatedFailureMode[] = [];

  createIntentCalls = 0;
  retrieveIntentCalls = 0;
  cancelIntentCalls = 0;
  createRefundCalls = 0;
  retrieveRefundCalls = 0;

  constructor(public providerScope = 'sim_default') {}

  reset(scope = this.providerScope): void {
    this.providerScope = scope;
    this.intents.clear();
    this.refunds.clear();
    this.idempotencyCache.clear();
    this.nextCreateIntentFailures.length = 0;
    this.nextCancelIntentFailures.length = 0;
    this.nextCreateRefundFailures.length = 0;
    this.nextRetrieveIntentFailures.length = 0;
    this.nextRetrieveRefundFailures.length = 0;
    this.createIntentCalls = 0;
    this.retrieveIntentCalls = 0;
    this.cancelIntentCalls = 0;
    this.createRefundCalls = 0;
    this.retrieveRefundCalls = 0;
  }

  simulateCardDecline(
    providerPaymentId: string,
    errorCode = 'card_declined',
  ): GatewayPaymentObservation {
    const rec = this.requireIntent(providerPaymentId);
    rec.collectionStatus = 'awaiting_payment';
    rec.lastErrorCode = errorCode;
    rec.observedAt = new Date();
    return this.toPaymentObservation(rec);
  }

  simulateRequiresAction(providerPaymentId: string): GatewayPaymentObservation {
    const rec = this.requireIntent(providerPaymentId);
    rec.collectionStatus = 'requires_action';
    rec.lastErrorCode = null;
    rec.observedAt = new Date();
    return this.toPaymentObservation(rec);
  }

  simulateProcessing(providerPaymentId: string): GatewayPaymentObservation {
    const rec = this.requireIntent(providerPaymentId);
    rec.collectionStatus = 'processing';
    rec.lastErrorCode = null;
    rec.observedAt = new Date();
    return this.toPaymentObservation(rec);
  }

  simulateCapture(
    providerPaymentId: string,
    overrides: Partial<{
      capturedAmountMinor: number;
      amountMinor: number;
      currency: string;
      providerScope: string;
      liveMode: boolean;
      captureMethod: string;
      paymentMethodType: string;
      correlationPaymentId: string | null;
      correlationCheckoutId: string | null;
    }> = {},
  ): GatewayPaymentObservation {
    const rec = this.requireIntent(providerPaymentId);
    rec.collectionStatus = 'captured';
    rec.amountMinor = overrides.amountMinor ?? rec.amountMinor;
    rec.capturedAmountMinor = overrides.capturedAmountMinor ?? rec.amountMinor;
    rec.currency = overrides.currency ?? rec.currency;
    rec.providerScope = overrides.providerScope ?? rec.providerScope;
    rec.liveMode = overrides.liveMode ?? rec.liveMode;
    rec.captureMethod = overrides.captureMethod ?? rec.captureMethod;
    rec.paymentMethodType =
      overrides.paymentMethodType ?? rec.paymentMethodType;
    if (overrides.correlationPaymentId !== undefined) {
      rec.correlationPaymentId = overrides.correlationPaymentId;
    }
    if (overrides.correlationCheckoutId !== undefined) {
      rec.correlationCheckoutId = overrides.correlationCheckoutId;
    }
    rec.lastErrorCode = null;
    rec.observedAt = new Date();
    return this.toPaymentObservation(rec);
  }

  simulateCancel(providerPaymentId: string): GatewayPaymentObservation {
    const rec = this.requireIntent(providerPaymentId);
    rec.collectionStatus = 'cancelled';
    rec.lastErrorCode = null;
    rec.observedAt = new Date();
    return this.toPaymentObservation(rec);
  }

  simulateRefundStatus(
    providerRefundId: string,
    status: PaymentRefundStatus,
    overrides: Partial<{
      amountMinor: number;
      currency: string;
      failureCode: string | null;
      liveMode: boolean;
    }> = {},
  ): GatewayRefundObservation {
    const rec = this.requireRefund(providerRefundId);
    rec.status = status;
    rec.amountMinor = overrides.amountMinor ?? rec.amountMinor;
    rec.currency = overrides.currency ?? rec.currency;
    rec.liveMode = overrides.liveMode ?? rec.liveMode;
    rec.failureCode =
      overrides.failureCode !== undefined
        ? overrides.failureCode
        : status === 'failed'
          ? 'refund_failed'
          : null;
    rec.observedAt = new Date();
    return this.toRefundObservation(rec);
  }

  createNormalizedEvent(
    providerObjectId: string,
    eventType: string,
    options: {
      providerEventId?: string;
      providerObjectType?: PaymentProviderEventObjectType;
      paymentObservation?: GatewayPaymentObservation;
      refundObservation?: GatewayRefundObservation;
      correlationPaymentId?: string | null;
      correlationCheckoutId?: string | null;
    } = {},
  ): SimulatedNormalizedEvent {
    const inferredType: PaymentProviderEventObjectType =
      options.providerObjectType ??
      (this.refunds.has(providerObjectId) ? 'refund' : 'payment_intent');

    const intent = this.intents.get(providerObjectId);
    const refund = this.refunds.get(providerObjectId);

    return {
      provider: this.provider,
      providerScope:
        options.paymentObservation?.providerScope ??
        options.refundObservation?.providerScope ??
        intent?.providerScope ??
        refund?.providerScope ??
        this.providerScope,
      providerEventId: options.providerEventId ?? `evt_sim_${randomUUID()}`,
      eventType,
      providerObjectType: inferredType,
      providerObjectId,
      correlationPaymentId:
        options.correlationPaymentId ??
        intent?.correlationPaymentId ??
        refund?.correlationPaymentId ??
        null,
      correlationCheckoutId:
        options.correlationCheckoutId ?? intent?.correlationCheckoutId ?? null,
      paymentObservation:
        options.paymentObservation ??
        (inferredType === 'payment_intent' && intent
          ? this.toPaymentObservation(intent)
          : undefined),
      refundObservation:
        options.refundObservation ??
        (inferredType === 'refund' && refund
          ? this.toRefundObservation(refund)
          : undefined),
    };
  }

  requireIntent(providerPaymentId: string): SimulatedIntentRecord {
    const rec = this.intents.get(providerPaymentId);
    if (!rec) {
      throw new PaymentGatewayError('PROVIDER_OBJECT_NOT_FOUND', false, false);
    }
    return rec;
  }

  requireRefund(providerRefundId: string): SimulatedRefundRecord {
    const rec = this.refunds.get(providerRefundId);
    if (!rec) {
      throw new PaymentGatewayError('PROVIDER_OBJECT_NOT_FOUND', false, false);
    }
    return rec;
  }

  toPaymentObservation(rec: SimulatedIntentRecord): GatewayPaymentObservation {
    const terminal =
      rec.collectionStatus === 'captured' ||
      rec.collectionStatus === 'cancelled';

    return {
      provider: this.provider,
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
      observedAt: rec.observedAt,
      clientSecret: terminal ? null : rec.clientSecret,
      lastErrorCode: rec.lastErrorCode,
    };
  }

  toRefundObservation(rec: SimulatedRefundRecord): GatewayRefundObservation {
    return {
      provider: this.provider,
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
      observedAt: rec.observedAt,
      failureCode: rec.failureCode,
    };
  }
}

export class SimulatedPaymentGateway implements PaymentGateway {
  readonly provider: PaymentProvider = 'simulated';

  constructor(private readonly store: SimulatedGatewayStore) {}

  get providerScope(): string {
    return this.store.providerScope;
  }

  async createPaymentIntent(
    input: CreatePaymentIntentInput,
  ): Promise<GatewayPaymentObservation> {
    assertGatewayIdentity(input, this);
    this.store.createIntentCalls += 1;
    const preFailure = this.consumeFailureBefore(
      this.store.nextCreateIntentFailures,
    );

    const reqFp = hashPayload({
      op: 'create_intent',
      paymentId: input.paymentId,
      checkoutId: input.checkoutId,
      customerUserId: input.customerUserId,
      amountMinor: input.amountMinor,
      currency: input.currency,
    });

    const cached = this.store.idempotencyCache.get(input.idempotencyKey);
    let rec: SimulatedIntentRecord;
    if (cached) {
      if (cached.fingerprint !== reqFp) {
        throw new PaymentGatewayError('IDEMPOTENCY_CONFLICT', false, false);
      }
      rec = cached.value as SimulatedIntentRecord;
    } else {
      const providerPaymentId = `pi_sim_${randomUUID()}`;
      rec = {
        providerScope: this.store.providerScope,
        providerPaymentId,
        collectionStatus: 'awaiting_payment',
        amountMinor: input.amountMinor,
        capturedAmountMinor: null,
        currency: 'usd',
        paymentMethodType: 'card',
        captureMethod: 'automatic',
        liveMode: false,
        correlationPaymentId: input.paymentId,
        correlationCheckoutId: input.checkoutId,
        clientSecret: `cs_sim_${providerPaymentId}_${randomUUID()}`,
        lastErrorCode: null,
        observedAt: new Date(),
      };
      this.store.intents.set(providerPaymentId, rec);
      this.store.idempotencyCache.set(input.idempotencyKey, {
        fingerprint: reqFp,
        value: rec,
      });
    }

    if (preFailure === 'timeout_after') {
      throw new PaymentGatewayError('PROVIDER_TIMEOUT_AFTER', true, true);
    }

    return this.store.toPaymentObservation(rec);
  }

  async retrievePaymentIntent(
    input: RetrievePaymentIntentInput,
  ): Promise<GatewayPaymentObservation> {
    assertGatewayIdentity(input, this);
    this.store.retrieveIntentCalls += 1;
    this.consumeFailureBefore(this.store.nextRetrieveIntentFailures);
    return this.store.toPaymentObservation(
      this.store.requireIntent(input.providerPaymentId),
    );
  }

  async cancelPaymentIntent(
    input: CancelPaymentIntentInput,
  ): Promise<GatewayPaymentObservation> {
    assertGatewayIdentity(input, this);
    this.store.cancelIntentCalls += 1;
    const preFailure = this.consumeFailureBefore(
      this.store.nextCancelIntentFailures,
    );

    const reqFp = hashPayload({
      op: 'cancel_intent',
      paymentId: input.paymentId,
      providerPaymentId: input.providerPaymentId,
    });
    const cached = this.store.idempotencyCache.get(input.idempotencyKey);
    let rec: SimulatedIntentRecord;
    if (cached) {
      if (cached.fingerprint !== reqFp) {
        throw new PaymentGatewayError('IDEMPOTENCY_CONFLICT', false, false);
      }
      rec = cached.value as SimulatedIntentRecord;
    } else {
      rec = this.store.requireIntent(input.providerPaymentId);
      if (rec.collectionStatus === 'captured') {
        throw new PaymentGatewayError('INTENT_ALREADY_CAPTURED', false, false);
      }
      if (rec.collectionStatus !== 'cancelled') {
        rec.collectionStatus = 'cancelled';
        rec.observedAt = new Date();
      }
      this.store.idempotencyCache.set(input.idempotencyKey, {
        fingerprint: reqFp,
        value: rec,
      });
    }

    if (preFailure === 'timeout_after') {
      throw new PaymentGatewayError('PROVIDER_TIMEOUT_AFTER', true, true);
    }

    return this.store.toPaymentObservation(rec);
  }

  async createCompensatingRefund(
    input: CreateCompensatingRefundInput,
  ): Promise<GatewayRefundObservation> {
    assertGatewayIdentity(input, this);
    this.store.createRefundCalls += 1;
    const preFailure = this.consumeFailureBefore(
      this.store.nextCreateRefundFailures,
    );

    const reqFp = hashPayload({
      op: 'create_refund',
      paymentId: input.paymentId,
      refundId: input.refundId,
      providerPaymentId: input.providerPaymentId,
      amountMinor: input.amountMinor,
      currency: input.currency,
    });
    const cached = this.store.idempotencyCache.get(input.idempotencyKey);
    let rec: SimulatedRefundRecord;
    if (cached) {
      if (cached.fingerprint !== reqFp) {
        throw new PaymentGatewayError('IDEMPOTENCY_CONFLICT', false, false);
      }
      rec = cached.value as SimulatedRefundRecord;
    } else {
      const intent = this.store.requireIntent(input.providerPaymentId);
      if (intent.collectionStatus !== 'captured') {
        throw new PaymentGatewayError('INTENT_NOT_CAPTURED', false, false);
      }
      const providerRefundId = `re_sim_${randomUUID()}`;
      rec = {
        providerScope: this.store.providerScope,
        providerRefundId,
        providerPaymentId: input.providerPaymentId,
        status: 'succeeded',
        amountMinor: input.amountMinor,
        currency: 'usd',
        liveMode: false,
        correlationPaymentId: input.paymentId,
        correlationRefundId: input.refundId,
        correlationCheckoutId: input.checkoutId,
        compensationReason: input.reason,
        failureCode: null,
        observedAt: new Date(),
      };
      this.store.refunds.set(providerRefundId, rec);
      this.store.idempotencyCache.set(input.idempotencyKey, {
        fingerprint: reqFp,
        value: rec,
      });
    }

    if (preFailure === 'timeout_after') {
      throw new PaymentGatewayError('PROVIDER_TIMEOUT_AFTER', true, true);
    }

    return this.store.toRefundObservation(rec);
  }

  async retrieveRefund(
    input: RetrieveRefundInput,
  ): Promise<GatewayRefundObservation> {
    assertGatewayIdentity(input, this);
    this.store.retrieveRefundCalls += 1;
    this.consumeFailureBefore(this.store.nextRetrieveRefundFailures);
    return this.store.toRefundObservation(
      this.store.requireRefund(input.providerRefundId),
    );
  }

  private consumeFailureBefore(
    queue: SimulatedFailureMode[],
  ): SimulatedFailureMode | null {
    const mode = queue.shift() ?? null;
    if (mode === 'timeout_before') {
      throw new PaymentGatewayError('PROVIDER_TIMEOUT_BEFORE', true, true);
    }
    if (mode === 'unavailable') {
      throw new PaymentGatewayError('PROVIDER_UNAVAILABLE', true, false);
    }
    if (mode === 'terminal_error') {
      throw new PaymentGatewayError('PROVIDER_REJECTED', false, false);
    }
    return mode;
  }
}

function reviveObservationDates<T extends { observedAt: Date | string }>(
  raw: T,
): T & { observedAt: Date } {
  return {
    ...raw,
    observedAt:
      raw.observedAt instanceof Date
        ? raw.observedAt
        : new Date(raw.observedAt),
  };
}

export class RemoteSimulatedPaymentGateway implements PaymentGateway {
  readonly provider: PaymentProvider = 'simulated';
  private readonly baseUrl: string;

  constructor(
    baseUrl: string,
    readonly providerScope: string,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  createPaymentIntent(
    input: CreatePaymentIntentInput,
  ): Promise<GatewayPaymentObservation> {
    assertGatewayIdentity(input, this);
    return this.postJson<GatewayPaymentObservation>(
      '/v1/payment-intents',
      input,
      true,
    ).then(reviveObservationDates);
  }

  retrievePaymentIntent(
    input: RetrievePaymentIntentInput,
  ): Promise<GatewayPaymentObservation> {
    assertGatewayIdentity(input, this);
    return this.postJson<GatewayPaymentObservation>(
      '/v1/payment-intents/retrieve',
      input,
      false,
    ).then(reviveObservationDates);
  }

  cancelPaymentIntent(
    input: CancelPaymentIntentInput,
  ): Promise<GatewayPaymentObservation> {
    assertGatewayIdentity(input, this);
    return this.postJson<GatewayPaymentObservation>(
      '/v1/payment-intents/cancel',
      input,
      true,
    ).then(reviveObservationDates);
  }

  createCompensatingRefund(
    input: CreateCompensatingRefundInput,
  ): Promise<GatewayRefundObservation> {
    assertGatewayIdentity(input, this);
    return this.postJson<GatewayRefundObservation>(
      '/v1/refunds',
      input,
      true,
    ).then(reviveObservationDates);
  }

  retrieveRefund(
    input: RetrieveRefundInput,
  ): Promise<GatewayRefundObservation> {
    assertGatewayIdentity(input, this);
    return this.postJson<GatewayRefundObservation>(
      '/v1/refunds/retrieve',
      input,
      false,
    ).then(reviveObservationDates);
  }

  private async postJson<T>(
    path: string,
    body: unknown,
    uncertainOnNetworkError: boolean,
  ): Promise<T> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch {
      throw new PaymentGatewayError(
        'PROVIDER_UNAVAILABLE',
        true,
        uncertainOnNetworkError,
      );
    }

    const rawText = await response.text();
    let parsed: unknown = null;
    if (rawText.length > 0) {
      try {
        parsed = JSON.parse(rawText) as unknown;
      } catch {
        throw new PaymentGatewayError(
          'PROVIDER_UNAVAILABLE',
          response.status >= 500,
          uncertainOnNetworkError,
        );
      }
    }

    if (!response.ok) {
      const errObj =
        parsed && typeof parsed === 'object'
          ? (parsed as {
              code?: unknown;
              retryable?: unknown;
              uncertain?: unknown;
              message?: unknown;
            })
          : {};
      throw new PaymentGatewayError(
        typeof errObj.code === 'string' ? errObj.code : 'PROVIDER_UNAVAILABLE',
        typeof errObj.retryable === 'boolean'
          ? errObj.retryable
          : response.status >= 500,
        typeof errObj.uncertain === 'boolean'
          ? errObj.uncertain
          : response.status >= 500 && uncertainOnNetworkError,
        typeof errObj.message === 'string'
          ? errObj.message
          : response.statusText,
      );
    }

    return parsed as T;
  }
}

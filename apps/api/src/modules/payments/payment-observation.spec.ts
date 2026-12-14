import { describe, it, expect } from 'vitest';
import type {
  GatewayPaymentObservation,
  GatewayRefundObservation,
} from './gateways/payment-gateway.contract.js';
import {
  assessPaymentReview,
  classifyFinancialReviewOutcome,
  detectPaymentMismatch,
  matchesVerifiedRefundObservation,
} from './payment-observation.js';

const payment = {
  id: 'payment',
  checkoutId: 'checkout',
  provider: 'simulated',
  providerScope: 'test',
  providerPaymentId: 'bound',
  expectedAmountMinor: 300,
  collectionStatus: 'awaiting_payment',
  reviewRequired: true,
  reviewReasonCode: 'PROVIDER_TIMEOUT',
} as const;
const capture: GatewayPaymentObservation = {
  provider: 'simulated',
  providerScope: 'test',
  providerPaymentId: 'bound',
  collectionStatus: 'captured',
  amountMinor: 300,
  capturedAmountMinor: 300,
  currency: 'USD',
  paymentMethodType: 'card',
  captureMethod: 'automatic',
  liveMode: false,
  correlationPaymentId: null,
  correlationCheckoutId: null,
  observedAt: new Date(0),
  clientSecret: null,
  lastErrorCode: null,
};

describe('payment observation', () => {
  it('requires both correlations before binding and rejects conflicting evidence after binding', () => {
    const unbound = { ...payment, providerPaymentId: null };
    const correlated = { ...capture, correlationPaymentId: payment.id };
    expect(detectPaymentMismatch(unbound, correlated)).toBe(
      'correlation_mismatch',
    );
    expect(
      detectPaymentMismatch(unbound, {
        ...correlated,
        correlationCheckoutId: payment.checkoutId,
      }),
    ).toBeNull();
    expect(detectPaymentMismatch(payment, capture)).toBeNull();
    expect(
      detectPaymentMismatch(payment, {
        ...capture,
        correlationCheckoutId: 'other',
      }),
    ).toBe('correlation_mismatch');
    expect(
      detectPaymentMismatch(payment, { ...capture, capturedAmountMinor: 100 }),
    ).toBe('captured_amount_mismatch');
    expect(
      detectPaymentMismatch(payment, { ...capture, providerScope: 'other' }),
    ).toBe('provider_identity_mismatch');
  });
  it('clears only matching execution uncertainty and keeps financial reviews', () => {
    const op = {
      status: 'review_required',
      lastErrorCode: 'PROVIDER_TIMEOUT',
    } as const;
    const ops = { createOp: null, cancelOp: op, refundOp: null };
    expect(assessPaymentReview(payment, capture, ops)).toBe('clear');
    expect(
      assessPaymentReview(
        payment,
        { ...capture, collectionStatus: 'processing' },
        ops,
      ),
    ).toBe('preserve');
    expect(
      assessPaymentReview(payment, capture, { ...ops, refundOp: op }),
    ).toBe('preserve');
    expect(
      assessPaymentReview(
        { ...payment, reviewReasonCode: 'amount_mismatch' },
        capture,
        ops,
      ),
    ).toBe('preserve');
    expect(
      assessPaymentReview(
        { ...payment, collectionStatus: 'cancelled' },
        capture,
        ops,
      ),
    ).toBe('conflict');
  });

  it('matches verified refund observations and classifies review event outcomes', () => {
    const event = {
      provider: 'simulated',
      providerScope: 'test',
      providerObjectId: 'pi_1',
      chargeRefundId: 're_1',
      chargeIdForRefundLookup: 'ch_1',
      chargeRefundAmountMinor: 300,
      chargeRefundCurrency: 'USD',
      attemptCount: 1,
    } as const;
    const local = {
      id: 'refund_1',
      paymentId: 'payment',
      providerRefundId: 're_1',
      amountMinor: 300,
      currency: 'USD',
    } as const;
    const refundObs: GatewayRefundObservation = {
      provider: 'simulated',
      providerScope: 'test',
      providerRefundId: 're_1',
      providerPaymentId: 'pi_1',
      providerChargeId: 'ch_1',
      status: 'succeeded',
      amountMinor: 300,
      currency: 'USD',
      liveMode: false,
      correlationRefundId: 'refund_1',
      correlationPaymentId: 'payment',
      correlationCheckoutId: 'checkout',
      compensationReason: null,
      observedAt: new Date(0),
      failureCode: null,
    };

    expect(matchesVerifiedRefundObservation(event, local, refundObs)).toBe(
      true,
    );
    expect(
      matchesVerifiedRefundObservation(event, local, {
        ...refundObs,
        liveMode: true,
      }),
    ).toBe(false);
    expect(
      matchesVerifiedRefundObservation(event, local, {
        ...refundObs,
        amountMinor: 299,
      }),
    ).toBe(false);

    expect(classifyFinancialReviewOutcome(event, local, 're_1', 5)).toBe(
      'ignored',
    );
    expect(
      classifyFinancialReviewOutcome(
        event,
        { ...local, providerRefundId: null },
        null,
        5,
      ),
    ).toBe('failed');
    expect(
      classifyFinancialReviewOutcome(
        { ...event, attemptCount: 5 },
        { ...local, providerRefundId: null },
        null,
        5,
      ),
    ).toBe('review_required');
    expect(classifyFinancialReviewOutcome(event, null, 're_1', 5)).toBe(
      'review_required',
    );
  });
});

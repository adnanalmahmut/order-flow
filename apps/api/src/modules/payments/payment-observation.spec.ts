import { describe, it, expect } from 'vitest';
import type { GatewayPaymentObservation } from './gateways/payment-gateway.contract.js';
import {
  assessPaymentReview,
  detectPaymentMismatch,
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
});

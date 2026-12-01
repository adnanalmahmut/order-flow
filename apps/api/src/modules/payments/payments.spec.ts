import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  PAYMENT_MAX_AMOUNT_MINOR,
  PAYMENT_MIN_AMOUNT_MINOR,
} from './payments.contract.js';
import { PaymentsException } from './payments.exception.js';
import {
  adminPaymentSchema,
  customerPaymentSchema,
  paymentListQuerySchema,
} from './payments.schemas.js';
import {
  assertSupportedPaymentAmount,
  assertValidApplicationTransition,
  assertValidCollectionTransition,
  assertValidRefundTransition,
  canTransitionApplicationStatus,
  canTransitionCollectionStatus,
  canTransitionRefundStatus,
} from './payments.state-machine.js';

describe('Payments domain monetary bounds & state machine', () => {
  describe('assertSupportedPaymentAmount', () => {
    it('accepts integer USD minor units inside [50, 99_999_999]', () => {
      expect(() =>
        assertSupportedPaymentAmount(PAYMENT_MIN_AMOUNT_MINOR, 'USD'),
      ).not.toThrow();
      expect(() =>
        assertSupportedPaymentAmount(PAYMENT_MAX_AMOUNT_MINOR, 'USD'),
      ).not.toThrow();
      expect(() => assertSupportedPaymentAmount(1_250, 'USD')).not.toThrow();
    });

    it('rejects out-of-range, non-integer, and non-USD amounts with PAYMENT_AMOUNT_UNSUPPORTED', () => {
      for (const bad of [
        0,
        49,
        PAYMENT_MAX_AMOUNT_MINOR + 1,
        -100,
        100.5,
        Number.NaN,
      ]) {
        expect(() => assertSupportedPaymentAmount(bad, 'USD')).toThrow(
          PaymentsException,
        );
      }
      expect(() => assertSupportedPaymentAmount(500, 'EUR')).toThrow(
        PaymentsException,
      );
      expect(() => assertSupportedPaymentAmount(5000, 'USD', 4000)).toThrow(
        PaymentsException,
      );
    });
  });

  describe('collection status transitions', () => {
    it('allows expected nonterminal progressions to captured or cancelled', () => {
      expect(
        canTransitionCollectionStatus('provisioning', 'awaiting_payment'),
      ).toBe(true);
      expect(canTransitionCollectionStatus('provisioning', 'cancelled')).toBe(
        true,
      );
      expect(
        canTransitionCollectionStatus('awaiting_payment', 'requires_action'),
      ).toBe(true);
      expect(
        canTransitionCollectionStatus('requires_action', 'awaiting_payment'),
      ).toBe(true);
      expect(
        canTransitionCollectionStatus('awaiting_payment', 'processing'),
      ).toBe(true);
      expect(canTransitionCollectionStatus('processing', 'captured')).toBe(
        true,
      );
      expect(
        canTransitionCollectionStatus('awaiting_payment', 'cancelled'),
      ).toBe(true);
    });

    it('forbids regression from terminal captured/cancelled or returning to provisioning', () => {
      expect(canTransitionCollectionStatus('captured', 'cancelled')).toBe(
        false,
      );
      expect(canTransitionCollectionStatus('captured', 'processing')).toBe(
        false,
      );
      expect(canTransitionCollectionStatus('cancelled', 'captured')).toBe(
        false,
      );
      expect(
        canTransitionCollectionStatus('awaiting_payment', 'provisioning'),
      ).toBe(false);
      expect(() =>
        assertValidCollectionTransition('captured', 'cancelled'),
      ).toThrow(PaymentsException);
    });
  });

  describe('application and refund status transitions', () => {
    it('requires captured collection before applying or rejecting', () => {
      expect(
        canTransitionApplicationStatus(
          'pending',
          'applied',
          'awaiting_payment',
        ),
      ).toBe(false);
      expect(
        canTransitionApplicationStatus('pending', 'applied', 'captured'),
      ).toBe(true);
      expect(
        canTransitionApplicationStatus('pending', 'rejected', 'captured'),
      ).toBe(true);
      expect(() =>
        assertValidApplicationTransition('applied', 'rejected', 'captured'),
      ).toThrow(PaymentsException);
    });

    it('forbids leaving succeeded refund status', () => {
      expect(canTransitionRefundStatus('requested', 'processing')).toBe(true);
      expect(canTransitionRefundStatus('failed', 'requested')).toBe(true);
      expect(canTransitionRefundStatus('processing', 'succeeded')).toBe(true);
      expect(canTransitionRefundStatus('succeeded', 'failed')).toBe(false);
      expect(() =>
        assertValidRefundTransition('succeeded', 'requested'),
      ).toThrow(PaymentsException);
    });
  });

  describe('schema validation and redaction', () => {
    it('strips undisclosed internal and provider secret fields from DTOs', () => {
      const now = new Date().toISOString();
      const base = {
        id: randomUUID(),
        checkoutId: randomUUID(),
        customerUserId: 'user-1',
        provider: 'stripe_test' as const,
        providerScope: 'acct_test',
        providerPaymentId: 'pi_test_123',
        clientSecret: 'pi_test_123_secret_do_not_expose',
        idempotencyKey: 'internal-key',
        requestFingerprint: 'internal-fp',
        expectedAmountMinor: 1500,
        currency: 'USD' as const,
        collectionStatus: 'awaiting_payment' as const,
        applicationStatus: 'pending' as const,
        capturedAmountMinor: null,
        capturedAt: null,
        appliedAt: null,
        cancelledAt: null,
        rejectionReasonCode: null,
        reviewRequired: false,
        reviewReasonCode: null,
        reconciliationRequestedAt: null,
        nextReconcileAt: null,
        createdAt: now,
        updatedAt: now,
        refund: null,
        operations: [
          {
            id: randomUUID(),
            operationType: 'create_intent' as const,
            refundId: null,
            idempotencyKey: 'secret-op-key',
            requestFingerprint: 'secret-op-fp',
            status: 'succeeded' as const,
            attemptCount: 1,
            firstAttemptAt: now,
            nextAttemptAt: null,
            lastErrorCode: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
      };

      const customerDto = customerPaymentSchema.parse(base);
      expect(customerDto).not.toHaveProperty('clientSecret');
      expect(customerDto).not.toHaveProperty('providerScope');
      expect(customerDto).not.toHaveProperty('providerPaymentId');
      expect(customerDto).not.toHaveProperty('idempotencyKey');
      expect(customerDto).not.toHaveProperty('customerUserId');

      const adminDto = adminPaymentSchema.parse(base);
      expect(adminDto).not.toHaveProperty('clientSecret');
      expect(adminDto).not.toHaveProperty('idempotencyKey');
      expect(adminDto.operations[0]).not.toHaveProperty('idempotencyKey');
      expect(adminDto.operations[0]).not.toHaveProperty('requestFingerprint');
    });

    it('parses admin list query defaults and booleans', () => {
      const parsed = paymentListQuerySchema.parse({ reviewRequired: 'true' });
      expect(parsed).toEqual({ limit: 20, reviewRequired: true });
    });
  });
});

import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';
import { paymentsConfig } from '../../config/index.js';
import type { DatabaseTransaction } from '../../infrastructure/database/database.types.js';
import { OrdersFacade } from '../orders/orders.facade.js';
import {
  PAYMENT_GATEWAY,
  type PaymentGateway,
  PaymentGatewayError,
} from './gateways/payment-gateway.contract.js';
import type { PaymentGatewayOperationType } from './payments.contract.js';
import {
  type EventClaim,
  type PaymentOperationRow,
  type PaymentProviderEventRow,
  PaymentsRepository,
} from './payments.repository.js';
import { SpanKind } from '@opentelemetry/api';
import {
  addActiveSpanEvent,
  SPAN,
  withSpan,
} from '../../infrastructure/observability/telemetry.tracing.js';
import { Metrics } from '../../infrastructure/observability/telemetry.metrics.js';

export interface ClassifiedGatewayError {
  code: string;
  retryable: boolean;
  uncertain: boolean;
}

export function buildOperationIdempotencyKey(
  operationType: PaymentGatewayOperationType,
  paymentId: string,
): string {
  return `orderflow:${operationType}:${paymentId}`;
}

export function buildOperationFingerprint(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export function computeBackoffMs(attemptCount: number): number {
  const exponent = Math.min(Math.max(attemptCount - 1, 0), 8);
  return Math.min(1_000 * 2 ** exponent, 300_000);
}

export function applyBoundedJitter(
  baseMs: number,
  jitterFraction = 0.25,
  random = Math.random,
): number {
  const clamped = Math.max(0, Math.min(jitterFraction, 0.5));
  const factor = 1 - clamped + random() * clamped;
  return Math.max(1, Math.round(baseMs * factor));
}

export function computeJitteredBackoffMs(attemptCount: number): number {
  return applyBoundedJitter(computeBackoffMs(attemptCount));
}

export class OperationLeaseLostError extends Error {
  constructor() {
    super('Operation lease lost before provider execution');
    this.name = 'OperationLeaseLostError';
  }
}

export function isWithinReplayWindow(
  firstAttemptAt: Date | null,
  dbNow: Date,
  replayWindowMs: number,
): boolean {
  if (!firstAttemptAt) {
    return true;
  }
  return dbNow.getTime() - firstAttemptAt.getTime() <= replayWindowMs;
}

const RECOVERABLE_EXECUTION_REVIEW_REASONS = new Set<string>([
  'PROVIDER_TIMEOUT',
  'PROVIDER_TIMEOUT_BEFORE',
  'PROVIDER_TIMEOUT_AFTER',
  'PROVIDER_UNAVAILABLE',
  'PROVIDER_UNEXPECTED_ERROR',
  'STRIPE_PROVIDER_UNAVAILABLE',
  'operation_attempts_exhausted',
]);

/**
 * Only operational uncertainty/exhaustion on the matching operation may be cleared
 * by a subsequent verified provider observation. Financial mismatches, disputes,
 * unexpected refunds, and scope errors are never auto-cleared.
 */
export function isRecoverableOperationReviewReason(
  reasonCode: string | null,
  operationType: PaymentGatewayOperationType,
  op: PaymentOperationRow | null,
): boolean {
  if (!reasonCode) return false;
  if (reasonCode === `${operationType}_replay_window_expired`) {
    return op === null || op.status === 'review_required';
  }
  if (
    operationType === 'cancel_intent' &&
    reasonCode === 'cancel_intent_unconfirmed'
  ) {
    return op === null || op.status === 'review_required';
  }
  return (
    RECOVERABLE_EXECUTION_REVIEW_REASONS.has(reasonCode) &&
    op !== null &&
    op.status === 'review_required' &&
    op.lastErrorCode === reasonCode
  );
}

@Injectable()
export class PaymentOperationsService {
  constructor(
    @Inject(paymentsConfig.KEY)
    private readonly config: ConfigType<typeof paymentsConfig>,
    @Inject(PAYMENT_GATEWAY)
    private readonly gateway: PaymentGateway,
    private readonly repository: PaymentsRepository,
    private readonly orders: OrdersFacade,
    private readonly logger: PinoLogger,
  ) {}

  /**
   * Every provider call passes through here, so this is the single
   * `payment.gateway.execute` boundary. The span classifies the outcome
   * without changing timeout or circuit-breaker behavior.
   */
  runWithTimeout<T>(work: () => Promise<T>): Promise<T> {
    return withSpan(
      SPAN.paymentGatewayExecute,
      async (span) => {
        const started = performance.now();
        try {
          const result = await this.runWithTimeoutUntraced(work);
          span.setAttribute('orderflow.gateway.outcome', 'success');
          Metrics.gatewayCall(
            this.gateway.provider,
            'success',
            performance.now() - started,
          );
          return result;
        } catch (error) {
          const classified = this.classifyError(error);
          const outcome = classified.code.startsWith('PROVIDER_TIMEOUT')
            ? 'timeout'
            : 'failure';
          span.setAttribute('orderflow.gateway.outcome', outcome);
          Metrics.gatewayCall(
            this.gateway.provider,
            outcome,
            performance.now() - started,
          );
          span.setAttribute('orderflow.gateway.error_code', classified.code);
          throw error;
        }
      },
      {
        kind: SpanKind.CLIENT,
        attributes: { 'orderflow.payment.provider': this.gateway.provider },
      },
    );
  }

  private async runWithTimeoutUntraced<T>(work: () => Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        work(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new PaymentGatewayError('PROVIDER_TIMEOUT', true, true));
          }, this.config.providerTimeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  classifyError(error: unknown): ClassifiedGatewayError {
    if (error instanceof PaymentGatewayError) {
      return {
        code: error.code,
        retryable: error.retryable,
        uncertain: error.uncertain,
      };
    }
    return {
      code: 'PROVIDER_UNEXPECTED_ERROR',
      retryable: true,
      uncertain: true,
    };
  }

  canReplayOperation(op: PaymentOperationRow, dbNow: Date): boolean {
    if (op.attemptCount >= this.config.maxRetryAttempts) {
      return false;
    }
    return isWithinReplayWindow(
      op.firstAttemptAt,
      dbNow,
      this.config.idempotencyReplayWindowMs,
    );
  }

  /** The caller holds the checkout, payment and operation locks, in that order. */
  async claimInTx(
    tx: DatabaseTransaction,
    op: PaymentOperationRow,
    workerId: string,
    options: {
      invalidReason?: string;
      retrieveOnly?: boolean;
      preserveExistingReview?: boolean;
    } = {},
  ): Promise<PaymentOperationRow | null> {
    const now = await this.repository.readDatabaseTime(tx);
    const due =
      op.status === 'in_progress'
        ? op.claimUntil !== null && op.claimUntil <= now
        : (op.status === 'pending' || op.status === 'uncertain') &&
          (op.nextAttemptAt === null || op.nextAttemptAt <= now);
    if (!due) return null;

    const exhausted = op.attemptCount >= this.config.maxRetryAttempts;
    const reason =
      options.invalidReason ??
      (exhausted
        ? 'operation_attempts_exhausted'
        : !options.retrieveOnly && !this.canReplayOperation(op, now)
          ? op.operationType + '_replay_window_expired'
          : null);
    if (reason) {
      const updated = await this.repository.updateOperationWithFence(
        tx,
        op.id,
        op.fenceToken,
        {
          status: 'review_required',
          fenceToken: op.fenceToken + 1,
          claimOwner: null,
          claimUntil: null,
          nextAttemptAt: null,
          lastErrorCode: reason,
          updatedAt: now,
        },
      );
      if (updated && !options.preserveExistingReview) {
        await this.repository.updatePayment(tx, op.paymentId, {
          reviewRequired: true,
          reviewReasonCode: reason,
          nextReconcileAt: null,
          updatedAt: now,
        });
      }
      return null;
    }

    const circuitOpenDelayMs = this.gateway.getCircuitOpenDelayMs?.() ?? null;
    if (circuitOpenDelayMs !== null && circuitOpenDelayMs > 0) {
      const deferUntil = new Date(now.getTime() + circuitOpenDelayMs);
      await this.repository.updateOperationWithFence(tx, op.id, op.fenceToken, {
        status: op.status === 'in_progress' ? 'uncertain' : op.status,
        claimOwner: null,
        claimUntil: null,
        nextAttemptAt: deferUntil,
        fenceToken: op.fenceToken + 1,
        lastErrorCode: 'PROVIDER_CIRCUIT_OPEN',
        updatedAt: now,
      });
      if (!options.preserveExistingReview) {
        await this.repository.updatePayment(tx, op.paymentId, {
          nextReconcileAt: deferUntil,
          updatedAt: now,
        });
      }
      return null;
    }

    return this.repository.updateOperationWithFence(tx, op.id, op.fenceToken, {
      status: 'in_progress',
      claimOwner: workerId,
      claimUntil: new Date(now.getTime() + this.config.claimLeaseMs),
      fenceToken: op.fenceToken + 1,
      updatedAt: now,
    });
  }

  /**
   * Executes a claimed financial operation only after the circuit breaker admits
   * the call, recording the monotonic attemptCount and immutable firstAttemptAt
   * immediately before invoking the provider. Local circuit rejections never
   * consume an attempt or initialize the replay window.
   */
  async executeOperationWithAdmission<T>(
    operationId: string,
    expectedFence: number,
    call: (gateway: PaymentGateway) => Promise<T>,
  ): Promise<T> {
    const admission = this.gateway.acquireCircuitAdmission?.();
    if (admission && !admission.admitted) {
      addActiveSpanEvent('payment.gateway.circuit_rejected');
      Metrics.circuitRejected(this.gateway.provider);
      Metrics.gatewayCall(this.gateway.provider, 'circuit_rejected', null);
      throw new PaymentGatewayError('PROVIDER_CIRCUIT_OPEN', true, false);
    }

    try {
      const started = await this.repository.recordOperationAttemptStart(
        operationId,
        expectedFence,
        this.config.maxRetryAttempts,
        this.config.idempotencyReplayWindowMs,
      );
      if (!started) {
        if (admission?.admitted) {
          admission.cancel();
        }
        throw new OperationLeaseLostError();
      }

      if (admission?.admitted) {
        return await admission.execute((rawGateway) =>
          this.runWithTimeout(() => call(rawGateway)),
        );
      }
      return await this.runWithTimeout(() => call(this.gateway));
    } catch (error) {
      if (error instanceof OperationLeaseLostError) {
        throw error;
      }
      throw error;
    }
  }

  /**
   * Executes a read-only gateway call with timeout enforcement inside the
   * circuit breaker's epoch-guarded execution scope.
   */
  async runReadWithTimeout<T>(
    call: (gateway: PaymentGateway) => Promise<T>,
  ): Promise<T> {
    const admission = this.gateway.acquireCircuitAdmission?.();
    if (admission) {
      if (!admission.admitted) {
        addActiveSpanEvent('payment.gateway.circuit_rejected');
        Metrics.circuitRejected(this.gateway.provider);
        Metrics.gatewayCall(this.gateway.provider, 'circuit_rejected', null);
        throw new PaymentGatewayError('PROVIDER_CIRCUIT_OPEN', true, false);
      }
      return admission.execute((rawGateway) =>
        this.runWithTimeout(() => call(rawGateway)),
      );
    }
    return this.runWithTimeout(() => call(this.gateway));
  }

  /**
   * Executes a webhook/event provider read only after circuit admission succeeds,
   * recording the event attempt immediately before calling the provider so
   * local circuit rejections never consume event retry budgets.
   */
  async runEventReadWithAdmission<T>(
    claim: EventClaim,
    call: (gateway: PaymentGateway) => Promise<T>,
    onStarted?: (updated: PaymentProviderEventRow) => void,
  ): Promise<
    { kind: 'ok'; value: T; event: PaymentProviderEventRow } | { kind: 'stale' }
  > {
    const admission = this.gateway.acquireCircuitAdmission?.();
    if (admission && !admission.admitted) {
      addActiveSpanEvent('payment.gateway.circuit_rejected');
      Metrics.circuitRejected(this.gateway.provider);
      Metrics.gatewayCall(this.gateway.provider, 'circuit_rejected', null);
      throw new PaymentGatewayError('PROVIDER_CIRCUIT_OPEN', true, false);
    }

    const started = await this.repository.recordEventAttemptStart(
      claim,
      this.config.maxRetryAttempts,
    );
    if (!started) {
      if (admission?.admitted) {
        admission.cancel();
      }
      // Distinguish a lost claim (another worker owns it) from an exhausted
      // budget on our own claim; only the latter is escalated.
      const escalated = await this.repository.escalateExhaustedEventClaim(
        claim,
        this.config.maxRetryAttempts,
      );
      if (escalated) {
        Metrics.paymentEventEscalated();
        this.logger.warn(
          {
            event: 'payment_provider_event_review_required',
            providerEventRecordId: escalated.id,
            attemptCount: escalated.attemptCount,
            reason: 'PROVIDER_EVENT_ATTEMPTS_EXHAUSTED',
          },
          'Provider event exhausted its attempt budget; escalated to review',
        );
      }
      return { kind: 'stale' };
    }
    onStarted?.(started);

    if (admission?.admitted) {
      const value = await admission.execute((gw) =>
        this.runWithTimeout(() => call(gw)),
      );
      return { kind: 'ok', value, event: started };
    }
    const value = await this.runWithTimeout(() => call(this.gateway));
    return { kind: 'ok', value, event: started };
  }

  async recordOperationFailure(
    checkoutId: string,
    paymentId: string,
    operationId: string,
    expectedFence: number,
    error: unknown,
  ): Promise<ClassifiedGatewayError & { escalated: boolean }> {
    if (error instanceof OperationLeaseLostError) {
      return {
        code: 'OPERATION_LEASE_LOST',
        retryable: true,
        uncertain: false,
        escalated: false,
      };
    }

    const classified = this.classifyError(error);
    const isCircuitRejected = classified.code === 'PROVIDER_CIRCUIT_OPEN';

    const outcome = await this.repository.transactionWithRetry(async (tx) => {
      await this.orders.lockCheckout(tx, checkoutId);
      const lockedPayment = await this.repository.lockPaymentByCheckoutId(
        tx,
        checkoutId,
      );
      if (!lockedPayment || lockedPayment.id !== paymentId) {
        return { stale: true, escalated: false };
      }

      const op = await this.repository.lockOperationById(tx, operationId);
      if (
        !op ||
        op.paymentId !== paymentId ||
        op.status !== 'in_progress' ||
        op.fenceToken !== expectedFence
      ) {
        return { stale: true, escalated: false };
      }

      const dbNow = await this.repository.readDatabaseTime(tx);
      if (isCircuitRejected) {
        const circuitDelayMs =
          this.gateway.getCircuitOpenDelayMs?.() ?? computeJitteredBackoffMs(1);
        const deferUntil = new Date(dbNow.getTime() + circuitDelayMs);
        const patched = await this.repository.updateOperationWithFence(
          tx,
          operationId,
          expectedFence,
          {
            status: op.attemptCount === 0 ? 'pending' : 'uncertain',
            claimOwner: null,
            claimUntil: null,
            nextAttemptAt: deferUntil,
            fenceToken: expectedFence + 1,
            lastErrorCode: 'PROVIDER_CIRCUIT_OPEN',
            updatedAt: dbNow,
          },
        );
        if (!patched) return { stale: true, escalated: false };
        if (!lockedPayment.reviewRequired) {
          await this.repository.updatePayment(tx, paymentId, {
            nextReconcileAt: deferUntil,
            updatedAt: dbNow,
          });
        }
        return { stale: false, escalated: false };
      }

      const canRetry =
        classified.retryable && this.canReplayOperation(op, dbNow);

      if (!canRetry) {
        const nextStatus =
          classified.uncertain ||
          classified.retryable ||
          op.operationType === 'create_compensating_refund'
            ? 'review_required'
            : 'failed_terminal';
        const patched = await this.repository.updateOperationWithFence(
          tx,
          operationId,
          expectedFence,
          {
            status: nextStatus,
            claimOwner: null,
            claimUntil: null,
            nextAttemptAt: null,
            lastErrorCode: classified.code,
            updatedAt: dbNow,
          },
        );
        if (!patched) return { stale: true, escalated: false };

        if (nextStatus === 'review_required') {
          if (!lockedPayment.reviewRequired) {
            await this.repository.updatePayment(tx, paymentId, {
              reviewRequired: true,
              reviewReasonCode: classified.code,
              nextReconcileAt: null,
              updatedAt: dbNow,
            });
          }
          return { stale: false, escalated: true };
        }
        return { stale: false, escalated: false };
      }

      const nextAttemptAt = new Date(
        dbNow.getTime() + computeJitteredBackoffMs(op.attemptCount),
      );
      const patched = await this.repository.updateOperationWithFence(
        tx,
        operationId,
        expectedFence,
        {
          status: classified.uncertain ? 'uncertain' : 'pending',
          claimOwner: null,
          claimUntil: null,
          nextAttemptAt,
          lastErrorCode: classified.code,
          updatedAt: dbNow,
        },
      );
      if (!patched) return { stale: true, escalated: false };

      await this.repository.updatePayment(tx, paymentId, {
        nextReconcileAt: nextAttemptAt,
        updatedAt: dbNow,
      });
      return { stale: false, escalated: false };
    });

    if (outcome.escalated) {
      this.logger.warn({
        event: 'payment_review_required',
        paymentId,
        checkoutId,
        provider: this.gateway.provider,
        outcome: classified.code,
      });
    } else if (!outcome.stale) {
      this.logger.warn({
        event: 'payment_reconciliation_failed',
        paymentId,
        checkoutId,
        provider: this.gateway.provider,
        outcome: classified.code,
      });
    }

    return { ...classified, escalated: outcome.escalated };
  }
}

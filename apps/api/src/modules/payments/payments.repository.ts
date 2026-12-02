import { Injectable } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
  sql,
} from 'drizzle-orm';
import type { z } from 'zod';
import { runTransactionWithRetry } from '../../infrastructure/database/transaction-retry.js';
import type {
  Database,
  DatabaseExecutor,
  DatabaseTransaction,
} from '../../infrastructure/database/database.types.js';
import { user } from '../../infrastructure/database/schema/auth.schema.js';
import type {
  AdminPaymentDetail,
  AdminPaymentOperationSummary,
  AdminPaymentPage,
  AdminPaymentRefundDetail,
  CustomerPaymentDetail,
  CustomerPaymentRefundDetail,
  PaymentGatewayOperationType,
  PaymentProvider,
} from './payments.contract.js';
import { PaymentsException } from './payments.exception.js';
import type { paymentListQuerySchema } from './payments.schemas.js';
import {
  paymentGatewayOperations,
  paymentProviderEvents,
  paymentRefunds,
  payments,
} from './payments.tables.js';
import { afterCommit } from '../../infrastructure/database/transaction-retry.js';
import {
  Metrics,
  type PaymentTransition,
} from '../../infrastructure/observability/telemetry.metrics.js';

export type PaymentRow = typeof payments.$inferSelect;
export type PaymentInsert = typeof payments.$inferInsert;
export type PaymentRefundRow = typeof paymentRefunds.$inferSelect;
export type PaymentRefundInsert = typeof paymentRefunds.$inferInsert;
export type PaymentOperationRow = typeof paymentGatewayOperations.$inferSelect;
export type PaymentOperationInsert =
  typeof paymentGatewayOperations.$inferInsert;
export type PaymentProviderEventRow = typeof paymentProviderEvents.$inferSelect;
export type EventClaim = Pick<
  PaymentProviderEventRow,
  'id' | 'eventFenceToken'
>;
export type PaymentProviderEventInsert =
  typeof paymentProviderEvents.$inferInsert;
type PaymentQuery = z.infer<typeof paymentListQuerySchema>;

export interface CustomerEligibility {
  id: string;
  emailVerified: boolean;
  banned: boolean | null;
  banExpires: Date | null;
  dbNow: Date;
}

export interface PaymentLookup {
  id: string;
  checkoutId: string;
  customerUserId: string;
  provider: PaymentProvider;
  providerScope: string;
  providerPaymentId: string | null;
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

export function mapCustomerRefund(
  row: PaymentRefundRow,
): CustomerPaymentRefundDetail {
  return {
    id: row.id,
    amountMinor: row.amountMinor,
    currency: 'USD',
    compensationReason: row.compensationReason,
    status: row.status,
    succeededAt: row.succeededAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function mapAdminRefund(
  row: PaymentRefundRow,
): AdminPaymentRefundDetail {
  return {
    ...mapCustomerRefund(row),
    provider: row.provider,
    providerScope: row.providerScope,
    providerRefundId: row.providerRefundId,
    failureCode: row.failureCode,
  };
}

export function mapAdminOperation(
  row: PaymentOperationRow,
): AdminPaymentOperationSummary {
  return {
    id: row.id,
    operationType: row.operationType,
    refundId: row.refundId,
    status: row.status,
    attemptCount: row.attemptCount,
    firstAttemptAt: row.firstAttemptAt?.toISOString() ?? null,
    nextAttemptAt: row.nextAttemptAt?.toISOString() ?? null,
    lastErrorCode: row.lastErrorCode,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function mapCustomerPayment(
  row: PaymentRow,
  refund: PaymentRefundRow | null,
): CustomerPaymentDetail {
  return {
    id: row.id,
    checkoutId: row.checkoutId,
    provider: row.provider,
    expectedAmountMinor: row.expectedAmountMinor,
    currency: 'USD',
    collectionStatus: row.collectionStatus,
    applicationStatus: row.applicationStatus,
    capturedAmountMinor: row.capturedAmountMinor,
    capturedAt: row.capturedAt?.toISOString() ?? null,
    appliedAt: row.appliedAt?.toISOString() ?? null,
    cancelledAt: row.cancelledAt?.toISOString() ?? null,
    rejectionReasonCode: row.rejectionReasonCode,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    refund: refund ? mapCustomerRefund(refund) : null,
  };
}

export function mapAdminPayment(
  row: PaymentRow,
  refund: PaymentRefundRow | null,
  operations: readonly PaymentOperationRow[],
): AdminPaymentDetail {
  return {
    id: row.id,
    checkoutId: row.checkoutId,
    customerUserId: row.customerUserId,
    provider: row.provider,
    providerScope: row.providerScope,
    providerPaymentId: row.providerPaymentId,
    expectedAmountMinor: row.expectedAmountMinor,
    currency: 'USD',
    collectionStatus: row.collectionStatus,
    applicationStatus: row.applicationStatus,
    capturedAmountMinor: row.capturedAmountMinor,
    capturedAt: row.capturedAt?.toISOString() ?? null,
    appliedAt: row.appliedAt?.toISOString() ?? null,
    cancelledAt: row.cancelledAt?.toISOString() ?? null,
    rejectionReasonCode: row.rejectionReasonCode,
    reviewRequired: row.reviewRequired,
    reviewReasonCode: row.reviewReasonCode,
    reconciliationRequestedAt:
      row.reconciliationRequestedAt?.toISOString() ?? null,
    verificationStatus: row.verificationStatus,
    verificationReason: row.verificationReason,
    verificationCompletedAt: row.verificationCompletedAt?.toISOString() ?? null,
    observedCollectionStatus: row.observedCollectionStatus,
    observedRefundStatus: row.observedRefundStatus,
    nextReconcileAt: row.nextReconcileAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    refund: refund ? mapAdminRefund(refund) : null,
    operations: operations.map(mapAdminOperation),
  };
}

@Injectable()
export class PaymentsRepository {
  constructor(@InjectDrizzle() private readonly db: Database) {}

  get executor(): DatabaseExecutor {
    return this.db;
  }

  transaction<T>(work: (tx: DatabaseTransaction) => Promise<T>): Promise<T> {
    return this.db.transaction(work);
  }

  transactionWithRetry<T>(
    work: (tx: DatabaseTransaction) => Promise<T>,
  ): Promise<T> {
    return runTransactionWithRetry(this.db, work, {
      scope: 'payments',
      exhaustedMessage: 'Concurrent payment update; retry request',
    });
  }

  // xmin identifies the exact row version observed before a provider read, even when
  // successive updates share a millisecond. Compare under the payment lock on return.
  async readPaymentVersion(
    tx: DatabaseTransaction,
    id: string,
  ): Promise<string | undefined> {
    const [row] = await tx
      .select({ version: sql<string>`xmin::text` })
      .from(payments)
      .where(eq(payments.id, id));
    return row?.version;
  }

  async readDatabaseTime(executor: DatabaseExecutor): Promise<Date> {
    const [row] = await executor
      .select({ dbNow: sql<Date | string>`clock_timestamp()` })
      .from(sql`(select 1) as _clock`);
    if (!row) {
      throw new Error('Failed to read database timestamp');
    }
    return toDate(row.dbNow);
  }

  async readCustomerEligibility(
    executor: DatabaseExecutor,
    userId: string,
    lockForShare = false,
  ): Promise<CustomerEligibility | null> {
    const query = executor
      .select({
        id: user.id,
        emailVerified: user.emailVerified,
        banned: user.banned,
        banExpires: user.banExpires,
      })
      .from(user)
      .where(eq(user.id, userId));

    const [row] = lockForShare ? await query.for('share') : await query;
    if (!row) return null;

    const dbNow = await this.readDatabaseTime(executor);
    return {
      id: row.id,
      emailVerified: row.emailVerified,
      banned: row.banned,
      banExpires: row.banExpires,
      dbNow,
    };
  }

  async findPaymentLookupById(
    executor: DatabaseExecutor,
    paymentId: string,
  ): Promise<PaymentLookup | null> {
    const [row] = await executor
      .select({
        id: payments.id,
        checkoutId: payments.checkoutId,
        customerUserId: payments.customerUserId,
        provider: payments.provider,
        providerScope: payments.providerScope,
        providerPaymentId: payments.providerPaymentId,
      })
      .from(payments)
      .where(eq(payments.id, paymentId));
    return row ?? null;
  }

  async findPaymentLookupByCheckoutId(
    executor: DatabaseExecutor,
    checkoutId: string,
  ): Promise<PaymentLookup | null> {
    const [row] = await executor
      .select({
        id: payments.id,
        checkoutId: payments.checkoutId,
        customerUserId: payments.customerUserId,
        provider: payments.provider,
        providerScope: payments.providerScope,
        providerPaymentId: payments.providerPaymentId,
      })
      .from(payments)
      .where(eq(payments.checkoutId, checkoutId));
    return row ?? null;
  }

  async findPaymentLookupByProviderId(
    executor: DatabaseExecutor,
    provider: PaymentProvider,
    providerScope: string,
    providerPaymentId: string,
  ): Promise<PaymentLookup | null> {
    const [row] = await executor
      .select({
        id: payments.id,
        checkoutId: payments.checkoutId,
        customerUserId: payments.customerUserId,
        provider: payments.provider,
        providerScope: payments.providerScope,
        providerPaymentId: payments.providerPaymentId,
      })
      .from(payments)
      .where(
        and(
          eq(payments.provider, provider),
          eq(payments.providerScope, providerScope),
          eq(payments.providerPaymentId, providerPaymentId),
        ),
      );
    return row ?? null;
  }

  async findPaymentLookupByRefundId(
    executor: DatabaseExecutor,
    provider: PaymentProvider,
    providerScope: string,
    providerRefundId: string,
  ): Promise<PaymentLookup | null> {
    const [row] = await executor
      .select({
        id: payments.id,
        checkoutId: payments.checkoutId,
        customerUserId: payments.customerUserId,
        provider: payments.provider,
        providerScope: payments.providerScope,
        providerPaymentId: payments.providerPaymentId,
      })
      .from(paymentRefunds)
      .innerJoin(payments, eq(paymentRefunds.paymentId, payments.id))
      .where(
        and(
          eq(paymentRefunds.provider, provider),
          eq(paymentRefunds.providerScope, providerScope),
          eq(paymentRefunds.providerRefundId, providerRefundId),
        ),
      );
    return row ?? null;
  }

  async lockPaymentByCheckoutId(
    tx: DatabaseTransaction,
    checkoutId: string,
  ): Promise<PaymentRow | null> {
    const [row] = await tx
      .select()
      .from(payments)
      .where(eq(payments.checkoutId, checkoutId))
      .for('update');
    return row ?? null;
  }

  async lockPaymentById(
    tx: DatabaseTransaction,
    paymentId: string,
  ): Promise<PaymentRow | null> {
    const [row] = await tx
      .select()
      .from(payments)
      .where(eq(payments.id, paymentId))
      .for('update');
    return row ?? null;
  }

  async insertPayment(
    tx: DatabaseTransaction,
    values: PaymentInsert,
  ): Promise<PaymentRow> {
    const [row] = await tx.insert(payments).values(values).returning();
    recordPaymentTransitions(null, row!);
    return row!;
  }

  async updatePayment(
    tx: DatabaseTransaction,
    paymentId: string,
    patch: Partial<typeof payments.$inferInsert>,
  ): Promise<PaymentRow> {
    // Prior state is read only when the patch can change a counted state, so
    // idempotent re-writes of the same status are never counted twice.
    const before = touchesCountedPaymentState(patch)
      ? await readCountedPaymentState(tx, paymentId)
      : null;
    const [row] = await tx
      .update(payments)
      .set(patch)
      .where(eq(payments.id, paymentId))
      .returning();
    if (!row) {
      throw new PaymentsException('PAYMENT_NOT_FOUND');
    }
    if (before) recordPaymentTransitions(before, row);
    return row;
  }

  async readRefundByPaymentId(
    executor: DatabaseExecutor,
    paymentId: string,
  ): Promise<PaymentRefundRow | null> {
    const [row] = await executor
      .select()
      .from(paymentRefunds)
      .where(eq(paymentRefunds.paymentId, paymentId));
    return row ?? null;
  }

  async lockRefundByPaymentId(
    tx: DatabaseTransaction,
    paymentId: string,
  ): Promise<PaymentRefundRow | null> {
    const [row] = await tx
      .select()
      .from(paymentRefunds)
      .where(eq(paymentRefunds.paymentId, paymentId))
      .for('update');
    return row ?? null;
  }

  async insertRefund(
    tx: DatabaseTransaction,
    values: PaymentRefundInsert,
  ): Promise<PaymentRefundRow> {
    const [row] = await tx.insert(paymentRefunds).values(values).returning();
    afterCommit(() => Metrics.refundTransition('requested'));
    return row!;
  }

  async updateRefund(
    tx: DatabaseTransaction,
    refundId: string,
    patch: Partial<typeof paymentRefunds.$inferInsert>,
  ): Promise<PaymentRefundRow> {
    const before =
      patch.status !== undefined
        ? (
            await tx
              .select({ status: paymentRefunds.status })
              .from(paymentRefunds)
              .where(eq(paymentRefunds.id, refundId))
          )[0]
        : undefined;
    const [row] = await tx
      .update(paymentRefunds)
      .set(patch)
      .where(eq(paymentRefunds.id, refundId))
      .returning();
    if (
      before &&
      row &&
      before.status !== row.status &&
      (row.status === 'succeeded' || row.status === 'failed')
    ) {
      const transition = row.status;
      afterCommit(() => Metrics.refundTransition(transition));
    }
    return row!;
  }

  async lockOperation(
    tx: DatabaseTransaction,
    paymentId: string,
    operationType: PaymentGatewayOperationType,
  ): Promise<PaymentOperationRow | null> {
    const [row] = await tx
      .select()
      .from(paymentGatewayOperations)
      .where(
        and(
          eq(paymentGatewayOperations.paymentId, paymentId),
          eq(paymentGatewayOperations.operationType, operationType),
        ),
      )
      .for('update');
    return row ?? null;
  }

  async readOperationById(
    executor: DatabaseExecutor,
    operationId: string,
  ): Promise<PaymentOperationRow | null> {
    const [row] = await executor
      .select()
      .from(paymentGatewayOperations)
      .where(eq(paymentGatewayOperations.id, operationId));
    return row ?? null;
  }

  async insertOperation(
    tx: DatabaseTransaction,
    values: PaymentOperationInsert,
  ): Promise<PaymentOperationRow> {
    const [row] = await tx
      .insert(paymentGatewayOperations)
      .values(values)
      .returning();
    return row!;
  }

  async lockOperationById(
    tx: DatabaseTransaction,
    operationId: string,
  ): Promise<PaymentOperationRow | null> {
    const [row] = await tx
      .select()
      .from(paymentGatewayOperations)
      .where(eq(paymentGatewayOperations.id, operationId))
      .for('update');
    return row ?? null;
  }

  async updateOperationWithFence(
    tx: DatabaseTransaction,
    operationId: string,
    expectedFenceToken: number,
    patch: Partial<typeof paymentGatewayOperations.$inferInsert>,
  ): Promise<PaymentOperationRow | null> {
    const [row] = await tx
      .update(paymentGatewayOperations)
      .set(patch)
      .where(
        and(
          eq(paymentGatewayOperations.id, operationId),
          eq(paymentGatewayOperations.fenceToken, expectedFenceToken),
        ),
      )
      .returning();
    return row ?? null;
  }

  async recordOperationAttemptStart(
    operationId: string,
    expectedFenceToken: number,
    maxRetryAttempts: number,
    replayWindowMs: number,
  ): Promise<PaymentOperationRow | null> {
    const [row] = await this.db
      .update(paymentGatewayOperations)
      .set({
        attemptCount: sql`${paymentGatewayOperations.attemptCount} + 1`,
        firstAttemptAt: sql`coalesce(${paymentGatewayOperations.firstAttemptAt}, clock_timestamp())`,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(paymentGatewayOperations.id, operationId),
          eq(paymentGatewayOperations.status, 'in_progress'),
          eq(paymentGatewayOperations.fenceToken, expectedFenceToken),
          isNotNull(paymentGatewayOperations.claimUntil),
          sql`${paymentGatewayOperations.claimUntil} > clock_timestamp()`,
          sql`${paymentGatewayOperations.attemptCount} < ${maxRetryAttempts}`,
          or(
            isNull(paymentGatewayOperations.firstAttemptAt),
            sql`clock_timestamp() - ${paymentGatewayOperations.firstAttemptAt} <= ${replayWindowMs} * interval '1 millisecond'`,
          ),
        ),
      )
      .returning();
    return row ?? null;
  }

  async insertProviderEvent(
    tx: DatabaseTransaction,
    values: PaymentProviderEventInsert,
  ): Promise<{ event: PaymentProviderEventRow; duplicate: boolean }> {
    const [inserted] = await tx
      .insert(paymentProviderEvents)
      .values(values)
      .onConflictDoNothing({
        target: [
          paymentProviderEvents.provider,
          paymentProviderEvents.providerScope,
          paymentProviderEvents.providerEventId,
        ],
      })
      .returning();

    if (inserted) {
      return { event: inserted, duplicate: false };
    }

    const [existing] = await tx
      .select()
      .from(paymentProviderEvents)
      .where(
        and(
          eq(paymentProviderEvents.provider, values.provider),
          eq(paymentProviderEvents.providerScope, values.providerScope),
          eq(paymentProviderEvents.providerEventId, values.providerEventId),
        ),
      );
    return { event: existing!, duplicate: true };
  }

  async readProviderEventById(
    executor: DatabaseExecutor,
    eventId: string,
  ): Promise<PaymentProviderEventRow | null> {
    const [row] = await executor
      .select()
      .from(paymentProviderEvents)
      .where(eq(paymentProviderEvents.id, eventId));
    return row ?? null;
  }

  private eventDueCondition() {
    const e = paymentProviderEvents;
    return and(
      inArray(e.processingStatus, ['received', 'failed']),
      or(isNull(e.nextAttemptAt), sql`${e.nextAttemptAt} <= clock_timestamp()`),
      or(
        isNull(e.eventClaimUntil),
        sql`${e.eventClaimUntil} <= clock_timestamp()`,
      ),
    );
  }

  async claimProviderEvent(eventId: string, leaseMs: number) {
    const e = paymentProviderEvents;
    const [row] = await this.executor
      .update(e)
      .set({
        eventFenceToken: sql`${e.eventFenceToken} + 1`,
        eventClaimUntil: sql`clock_timestamp() + ${leaseMs} * interval '1 millisecond'`,
      })
      .where(and(eq(e.id, eventId), this.eventDueCondition()))
      .returning();
    return row;
  }

  async recordEventAttemptStart(
    claim: EventClaim,
    maxRetryAttempts: number,
  ): Promise<PaymentProviderEventRow | null> {
    const e = paymentProviderEvents;
    const [row] = await this.executor
      .update(e)
      .set({
        attemptCount: sql`${e.attemptCount} + 1`,
      })
      .where(
        and(
          this.currentEventClaim(claim),
          sql`${e.attemptCount} < ${maxRetryAttempts}`,
        ),
      )
      .returning();
    return row ?? null;
  }

  /**
   * A worker can crash after recording the final permitted attempt. Its claim
   * then expires and the event stays due, while every later attempt start is
   * refused. Escalate such an exhausted, still-current claim to durable review
   * so it leaves due-work batches. The receipt, attempt count and verified
   * evidence columns are kept; nothing financial is mutated.
   */
  async escalateExhaustedEventClaim(
    claim: EventClaim,
    maxRetryAttempts: number,
  ): Promise<PaymentProviderEventRow | null> {
    const e = paymentProviderEvents;
    const [row] = await this.executor
      .update(e)
      .set({
        processingStatus: 'review_required',
        lastErrorCode: 'PROVIDER_EVENT_ATTEMPTS_EXHAUSTED',
        nextAttemptAt: null,
        eventClaimUntil: null,
      })
      .where(
        and(
          this.currentEventClaim(claim),
          sql`${e.attemptCount} >= ${maxRetryAttempts}`,
        ),
      )
      .returning();
    return row ?? null;
  }

  async deferProviderEventForCircuit(
    eventId: string,
    delayMs: number,
  ): Promise<void> {
    const e = paymentProviderEvents;
    await this.executor
      .update(e)
      .set({
        processingStatus: 'failed',
        nextAttemptAt: sql`clock_timestamp() + ${delayMs} * interval '1 millisecond'`,
        lastErrorCode: 'PROVIDER_CIRCUIT_OPEN',
      })
      .where(and(eq(e.id, eventId), this.eventDueCondition()));
  }

  private currentEventClaim(claim: EventClaim) {
    const e = paymentProviderEvents;
    return and(
      eq(e.id, claim.id),
      eq(e.eventFenceToken, claim.eventFenceToken),
      inArray(e.processingStatus, ['received', 'failed']),
      sql`${e.eventClaimUntil} > clock_timestamp()`,
    );
  }

  async lockEventClaim(tx: DatabaseTransaction, claim: EventClaim) {
    const [row] = await tx
      .select({ id: paymentProviderEvents.id })
      .from(paymentProviderEvents)
      .where(this.currentEventClaim(claim))
      .for('update');
    return Boolean(row);
  }

  async finishEventClaim(
    tx: DatabaseTransaction,
    claim: EventClaim,
    patch: Partial<PaymentProviderEventInsert>,
  ) {
    const [row] = await tx
      .update(paymentProviderEvents)
      .set({ ...patch, eventClaimUntil: null })
      .where(this.currentEventClaim(claim))
      .returning();
    return row;
  }

  async listDueOperationIds(
    executor: DatabaseExecutor,
    limit: number,
  ): Promise<string[]> {
    const rows = await executor
      .select({ id: paymentGatewayOperations.id })
      .from(paymentGatewayOperations)
      .where(
        or(
          and(
            inArray(paymentGatewayOperations.status, ['pending', 'uncertain']),
            or(
              isNull(paymentGatewayOperations.nextAttemptAt),
              sql`${paymentGatewayOperations.nextAttemptAt} <= clock_timestamp()`,
            ),
          ),
          and(
            eq(paymentGatewayOperations.status, 'in_progress'),
            isNotNull(paymentGatewayOperations.claimUntil),
            sql`${paymentGatewayOperations.claimUntil} <= clock_timestamp()`,
          ),
        ),
      )
      .orderBy(
        sql`coalesce(${paymentGatewayOperations.nextAttemptAt}, ${paymentGatewayOperations.createdAt}) asc`,
        asc(paymentGatewayOperations.id),
      )
      .limit(limit);
    return rows.map((r) => r.id);
  }

  async listDuePendingEventIds(
    executor: DatabaseExecutor,
    limit: number,
  ): Promise<string[]> {
    const rows = await executor
      .select({ id: paymentProviderEvents.id })
      .from(paymentProviderEvents)
      .where(this.eventDueCondition())
      .orderBy(
        sql`coalesce(${paymentProviderEvents.nextAttemptAt}, ${paymentProviderEvents.receivedAt}) asc`,
        asc(paymentProviderEvents.id),
      )
      .limit(limit);
    return rows.map((r) => r.id);
  }

  async listDuePaymentIdsForReconcile(
    executor: DatabaseExecutor,
    limit: number,
  ): Promise<string[]> {
    const rows = await executor
      .select({ id: payments.id })
      .from(payments)
      .where(
        and(
          eq(payments.reviewRequired, false),
          or(
            isNull(payments.nextReconcileAt),
            sql`${payments.nextReconcileAt} <= clock_timestamp()`,
          ),
          or(
            isNull(payments.reconcileClaimUntil),
            sql`${payments.reconcileClaimUntil} <= clock_timestamp()`,
          ),
          or(
            inArray(payments.collectionStatus, [
              'provisioning',
              'awaiting_payment',
              'requires_action',
              'processing',
            ]),
            and(
              eq(payments.collectionStatus, 'captured'),
              eq(payments.applicationStatus, 'pending'),
            ),
          ),
        ),
      )
      .orderBy(asc(payments.updatedAt), asc(payments.id))
      .limit(limit);
    return rows.map((r) => r.id);
  }

  async listDueRefundIdsForReconcile(
    executor: DatabaseExecutor,
    limit: number,
  ): Promise<
    Array<{
      refundId: string;
      paymentId: string;
      providerRefundId: string;
      provider: PaymentProvider;
      providerScope: string;
    }>
  > {
    const rows = await executor
      .select({
        provider: paymentRefunds.provider,
        providerScope: paymentRefunds.providerScope,
        refundId: paymentRefunds.id,
        paymentId: paymentRefunds.paymentId,
        providerRefundId: paymentRefunds.providerRefundId,
      })
      .from(paymentRefunds)
      .innerJoin(payments, eq(paymentRefunds.paymentId, payments.id))
      .where(
        and(
          inArray(paymentRefunds.status, ['requested', 'processing', 'failed']),
          isNotNull(paymentRefunds.providerRefundId),
          eq(payments.reviewRequired, false),
          or(
            isNull(paymentRefunds.nextReconcileAt),
            sql`${paymentRefunds.nextReconcileAt} <= clock_timestamp()`,
          ),
          or(
            isNull(paymentRefunds.reconcileClaimUntil),
            sql`${paymentRefunds.reconcileClaimUntil} <= clock_timestamp()`,
          ),
        ),
      )
      .orderBy(asc(paymentRefunds.updatedAt), asc(paymentRefunds.id))
      .limit(limit);
    return rows.map((r) => ({
      provider: r.provider,
      providerScope: r.providerScope,
      refundId: r.refundId,
      paymentId: r.paymentId,
      providerRefundId: r.providerRefundId!,
    }));
  }

  async requestAdminReconciliation(
    tx: DatabaseTransaction,
    paymentId: string,
    dbNow: Date,
  ): Promise<PaymentRow> {
    const [row] = await tx
      .select()
      .from(payments)
      .where(eq(payments.id, paymentId))
      .for('update');
    if (!row) {
      throw new PaymentsException('PAYMENT_NOT_FOUND');
    }
    if (
      row.verificationStatus === 'running' ||
      row.verificationStatus === 'queued'
    )
      return row;
    return this.updatePayment(tx, row.id, {
      reconciliationRequestedAt: dbNow,
      verificationStatus: 'queued',
      verificationAttempts: 0,
      verificationDueAt: dbNow,
      verificationCompletedAt: null,
      observedCollectionStatus: null,
      observedRefundStatus: null,
      verificationReason: null,
      updatedAt: dbNow,
    });
  }

  async listDueVerifications(limit: number) {
    return this.db
      .select({ id: payments.id })
      .from(payments)
      .where(
        and(
          inArray(payments.verificationStatus, ['queued', 'running']),
          isNotNull(payments.verificationDueAt),
          lte(payments.verificationDueAt, sql`clock_timestamp()`),
        ),
      )
      .orderBy(asc(payments.verificationDueAt), asc(payments.id))
      .limit(limit);
  }

  async claimVerification(id: string, worker: string, leaseMs: number) {
    const [payment] = await this.db
      .update(payments)
      .set({
        verificationStatus: 'running',
        reconcileFenceToken: sql`${payments.reconcileFenceToken} + 1`,
        reconcileClaimOwner: worker,
        verificationDueAt: sql`clock_timestamp() + ${leaseMs} * interval '1 millisecond'`,
      })
      .where(
        and(
          eq(payments.id, id),
          inArray(payments.verificationStatus, ['queued', 'running']),
          isNotNull(payments.verificationDueAt),
          lte(payments.verificationDueAt, sql`clock_timestamp()`),
        ),
      )
      .returning();
    return payment;
  }

  async readCustomerPaymentByCheckout(
    customerUserId: string,
    checkoutId: string,
  ): Promise<CustomerPaymentDetail> {
    const [row] = await this.db
      .select()
      .from(payments)
      .where(
        and(
          eq(payments.checkoutId, checkoutId),
          eq(payments.customerUserId, customerUserId),
        ),
      );
    if (!row) {
      throw new PaymentsException('PAYMENT_NOT_FOUND');
    }

    const refund = await this.readRefundByPaymentId(this.db, row.id);
    return mapCustomerPayment(row, refund);
  }

  async listAdminPayments(query: PaymentQuery): Promise<AdminPaymentPage> {
    const anchor = query.cursor
      ? this.db
          .select({ createdAt: payments.createdAt })
          .from(payments)
          .where(eq(payments.id, query.cursor))
      : undefined;

    const rows = await this.db
      .select()
      .from(payments)
      .where(
        and(
          query.collectionStatus
            ? eq(payments.collectionStatus, query.collectionStatus)
            : undefined,
          query.applicationStatus
            ? eq(payments.applicationStatus, query.applicationStatus)
            : undefined,
          query.reviewRequired !== undefined
            ? eq(payments.reviewRequired, query.reviewRequired)
            : undefined,
          anchor
            ? sql`(${payments.createdAt}, ${payments.id}) < (${anchor}, ${query.cursor}::uuid)`
            : undefined,
        ),
      )
      .orderBy(desc(payments.createdAt), desc(payments.id))
      .limit(query.limit + 1);

    const pageRows = rows.slice(0, query.limit);
    const items = await this.hydrateAdminPayments(pageRows);

    return {
      items,
      nextCursor: rows.length > query.limit ? items.at(-1)!.id : null,
    };
  }

  async readAdminPaymentById(paymentId: string): Promise<AdminPaymentDetail> {
    const [row] = await this.db
      .select()
      .from(payments)
      .where(eq(payments.id, paymentId));
    if (!row) {
      throw new PaymentsException('PAYMENT_NOT_FOUND');
    }

    const [detail] = await this.hydrateAdminPayments([row]);
    return detail!;
  }

  private async hydrateAdminPayments(
    paymentRows: readonly PaymentRow[],
  ): Promise<AdminPaymentDetail[]> {
    if (paymentRows.length === 0) return [];

    const paymentIds = paymentRows.map((row) => row.id);
    const [refundRows, operationRows] = await Promise.all([
      this.db
        .select()
        .from(paymentRefunds)
        .where(inArray(paymentRefunds.paymentId, paymentIds)),
      this.db
        .select()
        .from(paymentGatewayOperations)
        .where(inArray(paymentGatewayOperations.paymentId, paymentIds))
        .orderBy(
          asc(paymentGatewayOperations.createdAt),
          asc(paymentGatewayOperations.id),
        ),
    ]);

    const refundByPayment = new Map<string, PaymentRefundRow>();
    for (const row of refundRows) {
      refundByPayment.set(row.paymentId, row);
    }

    const operationsByPayment = new Map<string, PaymentOperationRow[]>();
    for (const row of operationRows) {
      const bucket = operationsByPayment.get(row.paymentId) ?? [];
      bucket.push(row);
      operationsByPayment.set(row.paymentId, bucket);
    }

    return paymentRows.map((row) =>
      mapAdminPayment(
        row,
        refundByPayment.get(row.id) ?? null,
        operationsByPayment.get(row.id) ?? [],
      ),
    );
  }

  /**
   * Read-only payment backlog snapshot (PostgreSQL time), classified like the
   * payment scheduler selects work. Retry backoff is pending, not overdue;
   * work is overdue only once due for longer than the grace period covering
   * a scheduler pass. Counts are capped at `cap + 1`; oldest ages use
   * index-ordered lookups and are never truncated by the cap.
   */
  async observeBacklog(
    executor: DatabaseExecutor,
    overdueGraceSeconds: number,
    cap: number,
    maxEventAttempts: number,
  ): Promise<PaymentBacklogSnapshot> {
    const limit = cap + 1;
    const result = await executor.execute<Record<string, string | null>>(sql`
      with t as (select clock_timestamp() as now,
                        clock_timestamp() - make_interval(secs => ${overdueGraceSeconds}) as overdue_before)
      select
        (select count(*) from (select 1 from payment_gateway_operations, t where status in ('pending', 'uncertain') and coalesce(next_attempt_at, created_at) <= t.now limit ${limit}) x)::text as op_due,
        (select count(*) from (select 1 from payment_gateway_operations, t where status in ('pending', 'uncertain') and next_attempt_at > t.now limit ${limit}) x)::text as op_backoff,
        (select count(*) from (select 1 from payment_gateway_operations, t where status = 'in_progress' and (claim_until is null or claim_until > t.now) limit ${limit}) x)::text as op_in_flight,
        (select count(*) from (select 1 from payment_gateway_operations, t where status = 'in_progress' and claim_until <= t.now limit ${limit}) x)::text as op_claim_expired,
        (select count(*) from (select 1 from payment_gateway_operations, t where (status in ('pending', 'uncertain') and coalesce(next_attempt_at, created_at) <= t.overdue_before) or (status = 'in_progress' and claim_until <= t.overdue_before) limit ${limit}) x)::text as op_overdue,
        (select extract(epoch from t.now - coalesce(o.next_attempt_at, o.created_at)) from payment_gateway_operations o, t where o.status in ('pending', 'uncertain') and coalesce(o.next_attempt_at, o.created_at) <= t.now order by coalesce(o.next_attempt_at, o.created_at) asc limit 1)::text as op_oldest_due_s,
        (select count(*) from (select 1 from payment_provider_events, t where processing_status in ('received', 'failed') and (next_attempt_at is null or next_attempt_at <= t.now) and (event_claim_until is null or event_claim_until <= t.now) limit ${limit}) x)::text as ev_due,
        (select count(*) from (select 1 from payment_provider_events, t where processing_status in ('received', 'failed') and next_attempt_at > t.now limit ${limit}) x)::text as ev_backoff,
        (select count(*) from (select 1 from payment_provider_events, t where processing_status in ('received', 'failed') and event_claim_until > t.now limit ${limit}) x)::text as ev_in_flight,
        (select count(*) from (select 1 from payment_provider_events where processing_status in ('received', 'failed') and attempt_count >= ${maxEventAttempts} limit ${limit}) x)::text as ev_exhausted,
        (select count(*) from (select 1 from payment_provider_events where processing_status = 'review_required' limit ${limit}) x)::text as ev_review,
        (select extract(epoch from t.now - coalesce(e.next_attempt_at, e.received_at)) from payment_provider_events e, t where e.processing_status in ('received', 'failed') and (e.next_attempt_at is null or e.next_attempt_at <= t.now) and (e.event_claim_until is null or e.event_claim_until <= t.now) order by coalesce(e.next_attempt_at, e.received_at) asc limit 1)::text as ev_oldest_due_s,
        (select count(*) from (select 1 from payments where review_required = true limit ${limit}) x)::text as review_required,
        (select count(*) from (select 1 from payment_refunds where status = 'requested' limit ${limit}) x)::text as rf_requested,
        (select count(*) from (select 1 from payment_refunds where status = 'processing' limit ${limit}) x)::text as rf_processing,
        (select count(*) from (select 1 from payment_refunds where status = 'failed' limit ${limit}) x)::text as rf_failed,
        (select extract(epoch from t.now - r.created_at) from payment_refunds r, t where r.status in ('requested', 'processing', 'failed') order by r.created_at asc limit 1)::text as rf_oldest_s
    `);
    const row = result.rows[0] ?? {};
    const n = (key: string) => Number(row[key] ?? 0);
    const age = (key: string) => {
      const value = row[key];
      return value === null || value === undefined
        ? null
        : Math.max(0, Number(value));
    };
    return {
      operations: {
        due: n('op_due'),
        backoff: n('op_backoff'),
        in_flight: n('op_in_flight'),
        claim_expired: n('op_claim_expired'),
      },
      operationsOverdue: n('op_overdue'),
      oldestDueOperationAgeSeconds: age('op_oldest_due_s'),
      providerEvents: {
        due: n('ev_due'),
        backoff: n('ev_backoff'),
        in_flight: n('ev_in_flight'),
        review_required: n('ev_review'),
      },
      providerEventsExhausted: n('ev_exhausted'),
      oldestDueProviderEventAgeSeconds: age('ev_oldest_due_s'),
      reviewRequired: n('review_required'),
      refunds: {
        requested: n('rf_requested'),
        processing: n('rf_processing'),
        failed: n('rf_failed'),
      },
      oldestUnresolvedRefundAgeSeconds: age('rf_oldest_s'),
    };
  }

  /**
   * Financial uniqueness invariants (one payment per checkout, one refund per
   * payment, one consumption per reservation) are enforced by validated
   * PostgreSQL unique constraints. This catalog read reports each guard that
   * is missing or not validated (1) so its absence is alertable; it never
   * scans business rows.
   */
  async observeInvariantGuards(
    executor: DatabaseExecutor,
  ): Promise<Record<string, number>> {
    const guards = {
      duplicate_payment: 'payment_checkout_unique',
      duplicate_refund: 'payment_refund_payment_unique',
      duplicate_inventory_consumption: 'reservation_event_reservation_type',
    } as const;
    const result = await executor.execute<{ conname: string }>(sql`
      select conname from pg_constraint
      where contype = 'u' and convalidated
        and conname in (${sql.join(
          Object.values(guards).map((name) => sql`${name}`),
          sql`, `,
        )})
    `);
    const present = new Set(result.rows.map((row) => row.conname));
    return Object.fromEntries(
      Object.entries(guards).map(([invariant, constraint]) => [
        invariant,
        present.has(constraint) ? 0 : 1,
      ]),
    );
  }
}

export interface PaymentBacklogSnapshot {
  operations: Record<'due' | 'backoff' | 'in_flight' | 'claim_expired', number>;
  operationsOverdue: number;
  oldestDueOperationAgeSeconds: number | null;
  providerEvents: Record<
    'due' | 'backoff' | 'in_flight' | 'review_required',
    number
  >;
  providerEventsExhausted: number;
  oldestDueProviderEventAgeSeconds: number | null;
  reviewRequired: number;
  refunds: Record<'requested' | 'processing' | 'failed', number>;
  oldestUnresolvedRefundAgeSeconds: number | null;
}

interface CountedPaymentState {
  provider: string;
  providerPaymentId: string | null;
  collectionStatus: string;
  applicationStatus: string;
  reviewRequired: boolean;
}

function touchesCountedPaymentState(
  patch: Partial<typeof payments.$inferInsert>,
): boolean {
  return (
    patch.collectionStatus !== undefined ||
    patch.applicationStatus !== undefined ||
    patch.reviewRequired !== undefined ||
    patch.providerPaymentId !== undefined
  );
}

async function readCountedPaymentState(
  tx: DatabaseTransaction,
  paymentId: string,
): Promise<CountedPaymentState | null> {
  const [row] = await tx
    .select({
      provider: payments.provider,
      providerPaymentId: payments.providerPaymentId,
      collectionStatus: payments.collectionStatus,
      applicationStatus: payments.applicationStatus,
      reviewRequired: payments.reviewRequired,
    })
    .from(payments)
    .where(eq(payments.id, paymentId));
  return row ?? null;
}

/**
 * Counts payment state changes once the enclosing transaction commits.
 * Telemetry only: the PostgreSQL rows remain the financial record.
 */
function recordPaymentTransitions(
  before: CountedPaymentState | null,
  after: CountedPaymentState,
): void {
  const transitions: PaymentTransition[] = [];
  if (!before) transitions.push('created');
  if (!before?.providerPaymentId && after.providerPaymentId) {
    transitions.push('intent_created');
  }
  if (before?.collectionStatus !== after.collectionStatus) {
    if (after.collectionStatus === 'captured') transitions.push('captured');
    if (after.collectionStatus === 'cancelled') transitions.push('cancelled');
  }
  if (before?.applicationStatus !== after.applicationStatus) {
    if (after.applicationStatus === 'applied') transitions.push('applied');
    if (after.applicationStatus === 'rejected') {
      transitions.push('application_rejected');
    }
  }
  if (!before?.reviewRequired && after.reviewRequired) {
    transitions.push('review_required');
  }
  if (transitions.length === 0) return;
  const provider = after.provider;
  afterCommit(() => {
    for (const transition of transitions) {
      Metrics.paymentTransition(transition, provider);
    }
  });
}

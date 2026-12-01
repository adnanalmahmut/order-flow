import { ConflictException, Injectable } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  sql,
} from 'drizzle-orm';
import type { z } from 'zod';
import { hasDatabaseCode } from '../../infrastructure/database/database-errors.js';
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

export type PaymentRow = typeof payments.$inferSelect;
export type PaymentInsert = typeof payments.$inferInsert;
export type PaymentRefundRow = typeof paymentRefunds.$inferSelect;
export type PaymentRefundInsert = typeof paymentRefunds.$inferInsert;
export type PaymentOperationRow = typeof paymentGatewayOperations.$inferSelect;
export type PaymentOperationInsert =
  typeof paymentGatewayOperations.$inferInsert;
export type PaymentProviderEventRow = typeof paymentProviderEvents.$inferSelect;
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

  async transactionWithRetry<T>(
    work: (tx: DatabaseTransaction) => Promise<T>,
  ): Promise<T> {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await this.db.transaction(work);
      } catch (error) {
        if (
          !hasDatabaseCode(error, '40001') &&
          !hasDatabaseCode(error, '40P01')
        ) {
          throw error;
        }
      }
    }
    throw new ConflictException('Concurrent payment update; retry request');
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
    return row!;
  }

  async updatePayment(
    tx: DatabaseTransaction,
    paymentId: string,
    patch: Partial<typeof payments.$inferInsert>,
  ): Promise<PaymentRow> {
    const [row] = await tx
      .update(payments)
      .set(patch)
      .where(eq(payments.id, paymentId))
      .returning();
    if (!row) {
      throw new PaymentsException('PAYMENT_NOT_FOUND');
    }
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
    return row!;
  }

  async updateRefund(
    tx: DatabaseTransaction,
    refundId: string,
    patch: Partial<typeof paymentRefunds.$inferInsert>,
  ): Promise<PaymentRefundRow> {
    const [row] = await tx
      .update(paymentRefunds)
      .set(patch)
      .where(eq(paymentRefunds.id, refundId))
      .returning();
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

  async claimOperationById(
    tx: DatabaseTransaction,
    operationId: string,
    claimOwner: string,
    leaseMs: number,
    maxAttempts: number,
  ): Promise<PaymentOperationRow | null> {
    const [row] = await tx
      .select()
      .from(paymentGatewayOperations)
      .where(eq(paymentGatewayOperations.id, operationId))
      .for('update', { skipLocked: true });
    if (!row) return null;

    const dbNow = await this.readDatabaseTime(tx);
    const leaseExpired =
      row.status === 'in_progress' &&
      row.claimUntil !== null &&
      row.claimUntil.getTime() <= dbNow.getTime();
    const isDueRetry =
      (row.status === 'pending' || row.status === 'uncertain') &&
      (row.nextAttemptAt === null ||
        row.nextAttemptAt.getTime() <= dbNow.getTime());

    if (!leaseExpired && !isDueRetry) {
      return null;
    }
    if (row.attemptCount >= maxAttempts) {
      return null;
    }

    const claimUntil = new Date(dbNow.getTime() + leaseMs);
    const [updated] = await tx
      .update(paymentGatewayOperations)
      .set({
        status: 'in_progress',
        attemptCount: row.attemptCount + 1,
        firstAttemptAt: row.firstAttemptAt ?? dbNow,
        claimOwner,
        claimUntil,
        fenceToken: row.fenceToken + 1,
        updatedAt: dbNow,
      })
      .where(
        and(
          eq(paymentGatewayOperations.id, row.id),
          eq(paymentGatewayOperations.fenceToken, row.fenceToken),
        ),
      )
      .returning();

    return updated ?? null;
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

  async updateProviderEvent(
    tx: DatabaseTransaction,
    eventId: string,
    patch: Partial<typeof paymentProviderEvents.$inferInsert>,
  ): Promise<PaymentProviderEventRow> {
    const [row] = await tx
      .update(paymentProviderEvents)
      .set(patch)
      .where(eq(paymentProviderEvents.id, eventId))
      .returning();
    return row!;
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
      .orderBy(asc(paymentGatewayOperations.createdAt))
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
      .where(
        and(
          inArray(paymentProviderEvents.processingStatus, [
            'received',
            'failed',
          ]),
          or(
            isNull(paymentProviderEvents.nextAttemptAt),
            sql`${paymentProviderEvents.nextAttemptAt} <= clock_timestamp()`,
          ),
        ),
      )
      .orderBy(
        asc(paymentProviderEvents.receivedAt),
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
            and(
              isNotNull(payments.nextReconcileAt),
              sql`${payments.nextReconcileAt} <= clock_timestamp()`,
            ),
            and(
              inArray(payments.collectionStatus, [
                'provisioning',
                'awaiting_payment',
                'requires_action',
                'processing',
              ]),
              or(
                isNull(payments.nextReconcileAt),
                sql`${payments.nextReconcileAt} <= clock_timestamp()`,
              ),
            ),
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
    Array<{ refundId: string; paymentId: string; providerRefundId: string }>
  > {
    const rows = await executor
      .select({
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
            isNull(payments.nextReconcileAt),
            sql`${payments.nextReconcileAt} <= clock_timestamp()`,
          ),
        ),
      )
      .orderBy(asc(paymentRefunds.updatedAt))
      .limit(limit);
    return rows.map((r) => ({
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
    return this.updatePayment(tx, row.id, {
      reconciliationRequestedAt: dbNow,
      nextReconcileAt: dbNow,
      updatedAt: dbNow,
    });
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
        .orderBy(asc(paymentGatewayOperations.createdAt)),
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
}

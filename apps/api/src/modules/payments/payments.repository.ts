import { Injectable } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { Database } from '../../infrastructure/database/database.types.js';
import type {
  AdminPaymentDetail,
  AdminPaymentOperationSummary,
  AdminPaymentPage,
  AdminPaymentRefundDetail,
  CustomerPaymentDetail,
  CustomerPaymentRefundDetail,
} from './payments.contract.js';
import { PaymentsException } from './payments.exception.js';
import type { paymentListQuerySchema } from './payments.schemas.js';
import {
  paymentGatewayOperations,
  paymentRefunds,
  payments,
} from './payments.tables.js';

type PaymentRow = typeof payments.$inferSelect;
type PaymentRefundRow = typeof paymentRefunds.$inferSelect;
type PaymentOperationRow = typeof paymentGatewayOperations.$inferSelect;
type PaymentQuery = z.infer<typeof paymentListQuerySchema>;

function mapCustomerRefund(row: PaymentRefundRow): CustomerPaymentRefundDetail {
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

function mapAdminRefund(row: PaymentRefundRow): AdminPaymentRefundDetail {
  return {
    ...mapCustomerRefund(row),
    provider: row.provider,
    providerScope: row.providerScope,
    providerRefundId: row.providerRefundId,
    failureCode: row.failureCode,
  };
}

function mapAdminOperation(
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

function mapCustomerPayment(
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

function mapAdminPayment(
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

    const [refund] = await this.db
      .select()
      .from(paymentRefunds)
      .where(eq(paymentRefunds.paymentId, row.id));

    return mapCustomerPayment(row, refund ?? null);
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

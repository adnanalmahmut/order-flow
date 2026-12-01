import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { user } from '../../infrastructure/database/schema/auth.schema.js';
import { checkouts } from '../orders/orders.tables.js';

export const payments = pgTable(
  'payments',
  {
    id: uuid().primaryKey(),
    checkoutId: uuid('checkout_id').notNull(),
    customerUserId: text('customer_user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'restrict' }),
    provider: text({ enum: ['simulated', 'stripe_test'] }).notNull(),
    providerScope: text('provider_scope').notNull(),
    providerPaymentId: text('provider_payment_id'),
    expectedAmountMinor: bigint('expected_amount_minor', {
      mode: 'number',
    }).notNull(),
    currency: text().notNull().default('USD'),
    collectionStatus: text('collection_status', {
      enum: [
        'provisioning',
        'awaiting_payment',
        'requires_action',
        'processing',
        'captured',
        'cancelled',
      ],
    })
      .notNull()
      .default('provisioning'),
    applicationStatus: text('application_status', {
      enum: ['pending', 'applied', 'rejected'],
    })
      .notNull()
      .default('pending'),
    capturedAmountMinor: bigint('captured_amount_minor', { mode: 'number' }),
    capturedAt: timestamp('captured_at', { withTimezone: true }),
    appliedAt: timestamp('applied_at', { withTimezone: true }),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    rejectionReasonCode: text('rejection_reason_code'),
    reviewRequired: boolean('review_required').notNull().default(false),
    reviewReasonCode: text('review_reason_code'),
    reconciliationRequestedAt: timestamp('reconciliation_requested_at', {
      withTimezone: true,
    }),
    verificationStatus: text('verification_status', {
      enum: ['queued', 'running', 'verified', 'review_required'],
    }),
    verificationReason: text('verification_reason'),
    verificationAttempts: integer('verification_attempts').notNull().default(0),
    verificationDueAt: timestamp('verification_due_at', { withTimezone: true }),
    verificationCompletedAt: timestamp('verification_completed_at', {
      withTimezone: true,
    }),
    observedCollectionStatus: text('observed_collection_status'),
    observedRefundStatus: text('observed_refund_status'),
    nextReconcileAt: timestamp('next_reconcile_at', { withTimezone: true }),
    reconcileClaimOwner: text('reconcile_claim_owner'),
    reconcileClaimUntil: timestamp('reconcile_claim_until', {
      withTimezone: true,
    }),
    reconcileFenceToken: integer('reconcile_fence_token').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique('payment_checkout_unique').on(t.checkoutId),
    unique('payment_refund_key').on(
      t.id,
      t.provider,
      t.providerScope,
      t.expectedAmountMinor,
      t.currency,
    ),
    foreignKey({
      name: 'payment_checkout_fk',
      columns: [
        t.checkoutId,
        t.customerUserId,
        t.expectedAmountMinor,
        t.currency,
      ],
      foreignColumns: [
        checkouts.id,
        checkouts.customerUserId,
        checkouts.totalAmountMinor,
        checkouts.currency,
      ],
    })
      .onDelete('restrict')
      .onUpdate('restrict'),
    uniqueIndex('payment_provider_payment_id_unique')
      .on(t.provider, t.providerScope, t.providerPaymentId)
      .where(sql`${t.providerPaymentId} is not null`),
    check(
      'payment_provider_valid',
      sql`${t.provider} in ('simulated', 'stripe_test')`,
    ),
    check(
      'payment_provider_scope_non_empty',
      sql`length(trim(${t.providerScope})) > 0`,
    ),
    check(
      'payment_provider_payment_id_non_empty',
      sql`${t.providerPaymentId} is null or length(trim(${t.providerPaymentId})) > 0`,
    ),
    check(
      'payment_expected_amount_bounds',
      sql`${t.expectedAmountMinor} between 50 and 99999999`,
    ),
    check('payment_currency_usd', sql`${t.currency} = 'USD'`),
    check(
      'payment_collection_status_valid',
      sql`${t.collectionStatus} in ('provisioning', 'awaiting_payment', 'requires_action', 'processing', 'captured', 'cancelled')`,
    ),
    check(
      'payment_application_status_valid',
      sql`${t.applicationStatus} in ('pending', 'applied', 'rejected')`,
    ),
    check(
      'payment_capture_invariants',
      sql`
      (
        ${t.collectionStatus} = 'captured'
        and ${t.capturedAmountMinor} = ${t.expectedAmountMinor}
        and ${t.capturedAt} is not null
        and ${t.cancelledAt} is null
        and ${t.providerPaymentId} is not null
      )
      or (
        ${t.collectionStatus} = 'cancelled'
        and ${t.cancelledAt} is not null
        and ${t.capturedAt} is null
        and ${t.capturedAmountMinor} is null
      )
      or (
        ${t.collectionStatus} in ('provisioning', 'awaiting_payment', 'requires_action', 'processing')
        and ${t.capturedAt} is null
        and ${t.capturedAmountMinor} is null
        and ${t.cancelledAt} is null
        and (${t.collectionStatus} = 'provisioning' or ${t.providerPaymentId} is not null)
      )`,
    ),
    check(
      'payment_application_invariants',
      sql`
      (
        ${t.applicationStatus} = 'pending'
        and ${t.appliedAt} is null
        and ${t.rejectionReasonCode} is null
      )
      or (
        ${t.applicationStatus} = 'applied'
        and ${t.collectionStatus} = 'captured'
        and ${t.appliedAt} is not null
        and ${t.rejectionReasonCode} is null
      )
      or (
        ${t.applicationStatus} = 'rejected'
        and ${t.collectionStatus} = 'captured'
        and ${t.appliedAt} is null
        and ${t.rejectionReasonCode} is not null
        and length(trim(${t.rejectionReasonCode})) > 0
      )`,
    ),
    check(
      'payment_review_invariants',
      sql`
      (
        ${t.reviewRequired} = false
        and ${t.reviewReasonCode} is null
      )
      or (
        ${t.reviewRequired} = true
        and ${t.reviewReasonCode} is not null
        and length(trim(${t.reviewReasonCode})) > 0
      )`,
    ),
    check(
      'payment_reconcile_fence_non_negative',
      sql`${t.reconcileFenceToken} >= 0`,
    ),
    index('payment_verification_due_idx')
      .on(t.verificationDueAt, t.id)
      .where(sql`${t.verificationDueAt} is not null`),
    index('payment_created_page').on(t.createdAt.desc(), t.id.desc()),
    index('payment_collection_status_page').on(
      t.collectionStatus,
      t.createdAt.desc(),
      t.id.desc(),
    ),
    index('payment_application_status_page').on(
      t.applicationStatus,
      t.createdAt.desc(),
      t.id.desc(),
    ),
    index('payment_review_required_page').on(
      t.reviewRequired,
      t.createdAt.desc(),
      t.id.desc(),
    ),
    index('payment_reconcile_due_idx')
      .on(t.nextReconcileAt, t.id)
      .where(sql`${t.nextReconcileAt} is not null`),
  ],
);

export const paymentRefunds = pgTable(
  'payment_refunds',
  {
    id: uuid().primaryKey(),
    paymentId: uuid('payment_id').notNull(),
    provider: text({ enum: ['simulated', 'stripe_test'] }).notNull(),
    providerScope: text('provider_scope').notNull(),
    providerRefundId: text('provider_refund_id'),
    amountMinor: bigint('amount_minor', { mode: 'number' }).notNull(),
    currency: text().notNull().default('USD'),
    compensationReason: text('compensation_reason', {
      enum: ['checkout_expired', 'checkout_cancelled'],
    }).notNull(),
    status: text({
      enum: ['requested', 'processing', 'succeeded', 'failed'],
    })
      .notNull()
      .default('requested'),
    failureCode: text('failure_code'),
    nextReconcileAt: timestamp('next_reconcile_at', { withTimezone: true }),
    reconcileClaimOwner: text('reconcile_claim_owner'),
    reconcileClaimUntil: timestamp('reconcile_claim_until', {
      withTimezone: true,
    }),
    reconcileAttempts: integer('reconcile_attempts').notNull().default(0),
    succeededAt: timestamp('succeeded_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique('payment_refund_payment_unique').on(t.paymentId),
    unique('payment_refund_payment_pair_key').on(t.id, t.paymentId),
    uniqueIndex('payment_refund_provider_id_unique')
      .on(t.provider, t.providerScope, t.providerRefundId)
      .where(sql`${t.providerRefundId} is not null`),
    foreignKey({
      name: 'payment_refund_payment_fk',
      columns: [
        t.paymentId,
        t.provider,
        t.providerScope,
        t.amountMinor,
        t.currency,
      ],
      foreignColumns: [
        payments.id,
        payments.provider,
        payments.providerScope,
        payments.expectedAmountMinor,
        payments.currency,
      ],
    })
      .onDelete('restrict')
      .onUpdate('restrict'),
    check(
      'payment_refund_amount_bounds',
      sql`${t.amountMinor} between 50 and 99999999`,
    ),
    check('payment_refund_currency_usd', sql`${t.currency} = 'USD'`),
    check(
      'payment_refund_reason_valid',
      sql`${t.compensationReason} in ('checkout_expired', 'checkout_cancelled')`,
    ),
    check(
      'payment_refund_status_valid',
      sql`${t.status} in ('requested', 'processing', 'succeeded', 'failed')`,
    ),
    check(
      'payment_refund_provider_id_non_empty',
      sql`${t.providerRefundId} is null or length(trim(${t.providerRefundId})) > 0`,
    ),
    check(
      'payment_refund_lifecycle_invariants',
      sql`
      (
        ${t.status} = 'succeeded'
        and ${t.succeededAt} is not null
        and ${t.providerRefundId} is not null
        and ${t.failureCode} is null
      )
      or (
        ${t.status} = 'failed'
        and ${t.succeededAt} is null
      )
      or (
        ${t.status} in ('requested', 'processing')
        and ${t.succeededAt} is null
        and ${t.failureCode} is null
      )`,
    ),
    check(
      'payment_refund_reconcile_attempts_non_negative',
      sql`${t.reconcileAttempts} >= 0`,
    ),
    // Bounded backlog observation of unresolved refunds, oldest first.
    index('payment_refund_unresolved_idx')
      .on(t.createdAt, t.id)
      .where(sql`${t.status} in ('requested', 'processing', 'failed')`),
    index('payment_refund_reconcile_due_idx')
      .on(t.nextReconcileAt, t.id)
      .where(sql`${t.nextReconcileAt} is not null`),
  ],
);

export const paymentGatewayOperations = pgTable(
  'payment_gateway_operations',
  {
    id: uuid().primaryKey(),
    paymentId: uuid('payment_id')
      .notNull()
      .references(() => payments.id, { onDelete: 'restrict' }),
    operationType: text('operation_type', {
      enum: ['create_intent', 'cancel_intent', 'create_compensating_refund'],
    }).notNull(),
    refundId: uuid('refund_id'),
    idempotencyKey: text('idempotency_key').notNull(),
    requestFingerprint: text('request_fingerprint').notNull(),
    status: text({
      enum: [
        'pending',
        'in_progress',
        'succeeded',
        'uncertain',
        'failed_terminal',
        'review_required',
      ],
    })
      .notNull()
      .default('pending'),
    attemptCount: integer('attempt_count').notNull().default(0),
    firstAttemptAt: timestamp('first_attempt_at', { withTimezone: true }),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
    claimOwner: text('claim_owner'),
    claimUntil: timestamp('claim_until', { withTimezone: true }),
    fenceToken: integer('fence_token').notNull().default(0),
    lastErrorCode: text('last_error_code'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique('payment_gateway_op_logical_unique').on(
      t.paymentId,
      t.operationType,
    ),
    unique('payment_gateway_op_idempotency_key_unique').on(t.idempotencyKey),
    foreignKey({
      name: 'payment_gateway_op_refund_fk',
      columns: [t.refundId, t.paymentId],
      foreignColumns: [paymentRefunds.id, paymentRefunds.paymentId],
    })
      .onDelete('restrict')
      .onUpdate('restrict'),
    check(
      'payment_gateway_op_type_valid',
      sql`${t.operationType} in ('create_intent', 'cancel_intent', 'create_compensating_refund')`,
    ),
    check(
      'payment_gateway_op_status_valid',
      sql`${t.status} in ('pending', 'in_progress', 'succeeded', 'uncertain', 'failed_terminal', 'review_required')`,
    ),
    check(
      'payment_gateway_op_refund_link',
      sql`(${t.operationType} = 'create_compensating_refund' and ${t.refundId} is not null) or (${t.operationType} <> 'create_compensating_refund' and ${t.refundId} is null)`,
    ),
    check(
      'payment_gateway_op_keys_non_empty',
      sql`length(trim(${t.idempotencyKey})) > 0 and length(trim(${t.requestFingerprint})) > 0`,
    ),
    check(
      'payment_gateway_op_counts_valid',
      sql`${t.attemptCount} >= 0 and ${t.fenceToken} >= 0`,
    ),
    check(
      'payment_gateway_op_first_attempt_consistent',
      sql`(${t.attemptCount} = 0 and ${t.firstAttemptAt} is null) or (${t.attemptCount} > 0 and ${t.firstAttemptAt} is not null)`,
    ),
    index('payment_gateway_op_due_idx')
      .on(t.status, t.nextAttemptAt, t.id)
      .where(sql`${t.status} in ('pending', 'in_progress', 'uncertain')`),
  ],
);

export const paymentProviderEvents = pgTable(
  'payment_provider_events',
  {
    id: uuid().primaryKey(),
    provider: text({ enum: ['simulated', 'stripe_test'] }).notNull(),
    providerScope: text('provider_scope').notNull(),
    providerEventId: text('provider_event_id').notNull(),
    eventType: text('event_type').notNull(),
    providerObjectType: text('provider_object_type', {
      enum: ['payment_intent', 'refund', 'other'],
    }).notNull(),
    providerObjectId: text('provider_object_id').notNull(),
    paymentId: uuid('payment_id').references(() => payments.id, {
      onDelete: 'restrict',
    }),
    // A charge without an expanded refund list needs an authoritative refund lookup.
    chargeIdForRefundLookup: text('charge_id_for_refund_lookup'),
    chargeRefundId: text('charge_refund_id'),
    chargeRefundAmountMinor: bigint('charge_refund_amount_minor', {
      mode: 'number',
    }),
    chargeRefundCurrency: text('charge_refund_currency'),
    eventClaimUntil: timestamp('event_claim_until', { withTimezone: true }),
    eventFenceToken: integer('event_fence_token').notNull().default(0),
    correlationPaymentId: uuid('correlation_payment_id'),
    correlationCheckoutId: uuid('correlation_checkout_id'),
    processingStatus: text('processing_status', {
      enum: ['received', 'processed', 'ignored', 'failed', 'review_required'],
    })
      .notNull()
      .default('received'),
    attemptCount: integer('attempt_count').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
    lastErrorCode: text('last_error_code'),
    receivedAt: timestamp('received_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    processedAt: timestamp('processed_at', { withTimezone: true }),
  },
  (t) => [
    unique('payment_provider_event_identity_unique').on(
      t.provider,
      t.providerScope,
      t.providerEventId,
    ),
    check(
      'payment_provider_event_provider_valid',
      sql`${t.provider} in ('simulated', 'stripe_test')`,
    ),
    check(
      'payment_provider_event_object_type_valid',
      sql`${t.providerObjectType} in ('payment_intent', 'refund', 'other')`,
    ),
    check(
      'payment_provider_event_status_valid',
      sql`${t.processingStatus} in ('received', 'processed', 'ignored', 'failed', 'review_required')`,
    ),
    check(
      'payment_provider_event_strings_non_empty',
      sql`length(trim(${t.providerScope})) > 0 and length(trim(${t.providerEventId})) > 0 and length(trim(${t.eventType})) > 0 and length(trim(${t.providerObjectId})) > 0`,
    ),
    check(
      'payment_provider_event_attempt_non_negative',
      sql`${t.attemptCount} >= 0`,
    ),
    check(
      'payment_provider_event_processed_at_consistent',
      sql`(${t.processingStatus} in ('processed', 'ignored') and ${t.processedAt} is not null) or (${t.processingStatus} in ('received', 'failed', 'review_required') and ${t.processedAt} is null)`,
    ),
    index('payment_provider_event_pending_idx')
      .on(t.processingStatus, t.nextAttemptAt, t.receivedAt, t.id)
      .where(sql`${t.processingStatus} in ('received', 'failed')`),
    index('payment_provider_event_review_idx')
      .on(t.receivedAt, t.id)
      .where(sql`${t.processingStatus} = 'review_required'`),
    index('payment_provider_event_payment_idx')
      .on(t.paymentId, t.receivedAt.desc())
      .where(sql`${t.paymentId} is not null`),
    index('payment_provider_event_object_idx').on(
      t.provider,
      t.providerScope,
      t.providerObjectId,
    ),
  ],
);

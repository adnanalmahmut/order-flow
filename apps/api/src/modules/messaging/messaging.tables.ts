import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';

export const outboxEvents = pgTable(
  'outbox_events',
  {
    id: uuid().primaryKey(),
    eventType: text('event_type').notNull(),
    aggregateType: text('aggregate_type').notNull(),
    aggregateId: uuid('aggregate_id').notNull(),
    payload: jsonb().$type<Record<string, unknown>>().notNull(),
    correlationId: text('correlation_id'),
    causationId: uuid('causation_id'),
    // Optional W3C trace context of the publishing operation. Telemetry only:
    // never part of the domain payload, routing or idempotency keys.
    traceparent: text(),
    tracestate: text(),
    occurredAt: timestamp('occurred_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check(
      'outbox_event_traceparent_format',
      sql`${t.traceparent} is null or ${t.traceparent} ~ '^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$'`,
    ),
    check(
      'outbox_event_tracestate_bounded',
      sql`${t.tracestate} is null or (${t.traceparent} is not null and length(${t.tracestate}) <= 512)`,
    ),
    check(
      'outbox_event_strings_non_empty',
      sql`length(trim(${t.eventType})) > 0 and length(trim(${t.aggregateType})) > 0`,
    ),
    check(
      'outbox_event_payload_object',
      sql`jsonb_typeof(${t.payload}) = 'object'`,
    ),
    index('outbox_event_aggregate_idx').on(
      t.aggregateType,
      t.aggregateId,
      t.occurredAt,
    ),
  ],
);

export const outboxDeliveries = pgTable(
  'outbox_deliveries',
  {
    id: uuid().primaryKey(),
    eventId: uuid('event_id')
      .notNull()
      .references(() => outboxEvents.id, {
        onDelete: 'restrict',
        onUpdate: 'restrict',
      }),
    consumer: text().notNull(),
    queueName: text('queue_name').notNull(),
    state: text({
      enum: [
        'pending',
        'dispatching',
        'dispatched',
        'processing',
        'completed',
        'dead_lettered',
      ],
    })
      .notNull()
      .default('pending'),
    availableAt: timestamp('available_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    dispatchAttempts: integer('dispatch_attempts').notNull().default(0),
    processAttempts: integer('process_attempts').notNull().default(0),
    leaseOwner: text('lease_owner'),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    generation: integer().notNull().default(1),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    lastErrorCode: text('last_error_code'),
    lastDispatchedAt: timestamp('last_dispatched_at', { withTimezone: true }),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    deadLetteredAt: timestamp('dead_lettered_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique('outbox_delivery_event_consumer_unique').on(t.eventId, t.consumer),
    unique('outbox_delivery_identity_key').on(t.id, t.eventId, t.consumer),
    check(
      'outbox_delivery_consumer_non_empty',
      sql`length(trim(${t.consumer})) > 0`,
    ),
    check(
      'outbox_delivery_queue_valid',
      sql`${t.queueName} in ('commerce-events', 'checkout-processing')`,
    ),
    check(
      'outbox_delivery_state_valid',
      sql`${t.state} in ('pending', 'dispatching', 'dispatched', 'processing', 'completed', 'dead_lettered')`,
    ),
    check(
      'outbox_delivery_counts_valid',
      sql`${t.dispatchAttempts} >= 0 and ${t.processAttempts} >= 0 and ${t.generation} >= 1`,
    ),
    check(
      'outbox_delivery_terminal_timestamps',
      sql`
      (
        ${t.state} = 'completed'
        and ${t.completedAt} is not null
        and ${t.deadLetteredAt} is null
      )
      or (
        ${t.state} = 'dead_lettered'
        and ${t.deadLetteredAt} is not null
        and ${t.completedAt} is null
      )
      or (
        ${t.state} in ('pending', 'dispatching', 'dispatched', 'processing')
        and ${t.completedAt} is null
        and ${t.deadLetteredAt} is null
      )`,
    ),
    check(
      'outbox_delivery_lease_invariants',
      sql`
      (
        ${t.state} in ('pending', 'completed', 'dead_lettered')
        and ${t.leaseOwner} is null
        and ${t.leaseUntil} is null
      )
      or (
        ${t.state} in ('dispatching', 'processing')
        and ${t.leaseOwner} is not null
        and ${t.leaseUntil} is not null
      )
      or (
        ${t.state} = 'dispatched'
        and ${t.leaseUntil} is not null
        and ${t.lastDispatchedAt} is not null
      )`,
    ),
    index('outbox_delivery_due_idx')
      .on(t.state, t.nextAttemptAt, t.availableAt, t.id)
      .where(
        sql`${t.state} in ('pending', 'dispatching', 'dispatched', 'processing')`,
      ),
    // Bounded backlog observation of repair-eligible (expired-lease) work.
    index('outbox_delivery_lease_idx')
      .on(t.leaseUntil, t.id)
      .where(sql`${t.state} in ('dispatching', 'dispatched', 'processing')`),
    index('outbox_delivery_dlq_idx')
      .on(t.deadLetteredAt.desc(), t.id.desc())
      .where(sql`${t.state} = 'dead_lettered'`),
  ],
);

export const inboxMessages = pgTable(
  'inbox_messages',
  {
    consumer: text().notNull(),
    eventId: uuid('event_id')
      .notNull()
      .references(() => outboxEvents.id, {
        onDelete: 'restrict',
        onUpdate: 'restrict',
      }),
    deliveryId: uuid('delivery_id')
      .notNull()
      .references(() => outboxDeliveries.id, {
        onDelete: 'restrict',
        onUpdate: 'restrict',
      }),
    processedAt: timestamp('processed_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'inbox_messages_pk', columns: [t.consumer, t.eventId] }),
    foreignKey({
      name: 'inbox_message_delivery_identity_fk',
      columns: [t.deliveryId, t.eventId, t.consumer],
      foreignColumns: [
        outboxDeliveries.id,
        outboxDeliveries.eventId,
        outboxDeliveries.consumer,
      ],
    })
      .onDelete('restrict')
      .onUpdate('restrict'),
    check(
      'inbox_message_consumer_non_empty',
      sql`length(trim(${t.consumer})) > 0`,
    ),
  ],
);

export const outboxDeadLetterAudits = pgTable(
  'outbox_dead_letter_audits',
  {
    id: uuid().primaryKey(),
    deliveryId: uuid('delivery_id')
      .notNull()
      .references(() => outboxDeliveries.id, {
        onDelete: 'restrict',
        onUpdate: 'restrict',
      }),
    actor: text().notNull(),
    reason: text().notNull(),
    previousGeneration: integer('previous_generation').notNull(),
    newGeneration: integer('new_generation').notNull(),
    replayedAt: timestamp('replayed_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check(
      'outbox_dlq_audit_strings_non_empty',
      sql`length(trim(${t.actor})) > 0 and length(trim(${t.reason})) > 0`,
    ),
    check(
      'outbox_dlq_audit_generation_progressed',
      sql`${t.previousGeneration} >= 1 and ${t.newGeneration} > ${t.previousGeneration}`,
    ),
    index('outbox_dlq_audit_delivery_idx').on(
      t.deliveryId,
      t.replayedAt.desc(),
    ),
  ],
);

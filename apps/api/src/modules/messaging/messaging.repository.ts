import { Injectable } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, asc, desc, eq, inArray, isNotNull, lte, sql } from 'drizzle-orm';
import type {
  Database,
  DatabaseExecutor,
  DatabaseTransaction,
} from '../../infrastructure/database/database.types.js';
import {
  runTransactionWithRetry,
  type TransactionRetryOptions,
} from '../../infrastructure/database/transaction-retry.js';
import {
  inboxMessages,
  outboxDeadLetterAudits,
  outboxDeliveries,
  outboxEvents,
} from './messaging.tables.js';

export type OutboxEventRow = typeof outboxEvents.$inferSelect;
export type OutboxDeliveryRow = typeof outboxDeliveries.$inferSelect;
export type OutboxDeadLetterAuditRow =
  typeof outboxDeadLetterAudits.$inferSelect;

export type OutboxBacklogState =
  | 'due'
  | 'backoff'
  | 'scheduled'
  | 'in_flight'
  | 'lease_expired'
  | 'dead_lettered';

export interface ClaimedOutboxDelivery {
  delivery: OutboxDeliveryRow;
  event: OutboxEventRow;
}

/**
 * Messaging transactions use READ COMMITTED with explicit row-level locks
 * (`FOR UPDATE` / `FOR UPDATE SKIP LOCKED`), generation CAS predicates, and the
 * `inbox_messages (consumer, event_id)` primary key (`ON CONFLICT DO NOTHING`)
 * instead of SERIALIZABLE SSI, avoiding cross-delivery predicate lock aborts
 * while preserving at-least-once relay and exactly-once consumer semantics.
 */
export const MESSAGING_TRANSACTION_RETRY_POLICY = {
  scope: 'messaging',
  exhaustedMessage: 'Concurrent change; retry the request',
  maxAttempts: 5,
  backoff: { initialDelayMs: 15, maxDelayMs: 250 },
} as const satisfies TransactionRetryOptions;

@Injectable()
export class MessagingRepository {
  constructor(
    @InjectDrizzle()
    private readonly db: Database,
  ) {}

  get executor(): DatabaseExecutor {
    return this.db;
  }

  async readDatabaseTime(executor: DatabaseExecutor): Promise<Date> {
    const result = await executor.execute<{ now: Date | string }>(
      sql`select clock_timestamp() as now`,
    );
    const raw = result.rows[0]?.now;
    return raw instanceof Date ? raw : new Date(String(raw));
  }

  transactionWithRetry<T>(
    work: (tx: DatabaseTransaction) => Promise<T>,
  ): Promise<T> {
    return runTransactionWithRetry(
      this.db,
      work,
      MESSAGING_TRANSACTION_RETRY_POLICY,
    );
  }

  async insertEventAndDeliveries(
    tx: DatabaseTransaction,
    event: typeof outboxEvents.$inferInsert,
    deliveries: readonly (typeof outboxDeliveries.$inferInsert)[],
  ): Promise<{ event: OutboxEventRow; deliveries: OutboxDeliveryRow[] }> {
    const [insertedEvent] = await tx
      .insert(outboxEvents)
      .values(event)
      .returning();

    const insertedDeliveries =
      deliveries.length > 0
        ? await tx
            .insert(outboxDeliveries)
            .values([...deliveries])
            .returning()
        : [];

    return {
      event: insertedEvent!,
      deliveries: insertedDeliveries,
    };
  }

  async claimDueDeliveries(
    tx: DatabaseTransaction,
    limit: number,
    workerId: string,
    leaseMs: number,
  ): Promise<ClaimedOutboxDelivery[]> {
    const dbNow = await this.readDatabaseTime(tx);
    const leaseUntil = new Date(dbNow.getTime() + leaseMs);

    const lockedRows = await tx
      .select()
      .from(outboxDeliveries)
      .where(
        and(
          eq(outboxDeliveries.state, 'pending'),
          lte(outboxDeliveries.nextAttemptAt, dbNow),
        ),
      )
      .orderBy(asc(outboxDeliveries.nextAttemptAt), asc(outboxDeliveries.id))
      .limit(limit)
      .for('update', { skipLocked: true });

    if (lockedRows.length === 0) {
      return [];
    }

    const claimedIds = lockedRows.map((row) => row.id);
    const updatedDeliveries = await tx
      .update(outboxDeliveries)
      .set({
        state: 'dispatching',
        dispatchAttempts: sql`${outboxDeliveries.dispatchAttempts} + 1`,
        generation: sql`${outboxDeliveries.generation} + 1`,
        leaseOwner: workerId,
        leaseUntil,
        updatedAt: dbNow,
      })
      .where(inArray(outboxDeliveries.id, claimedIds))
      .returning();

    const eventIds = [...new Set(updatedDeliveries.map((d) => d.eventId))];
    const events = await tx
      .select()
      .from(outboxEvents)
      .where(inArray(outboxEvents.id, eventIds));
    const eventsById = new Map(events.map((e) => [e.id, e]));

    return updatedDeliveries
      .map((delivery) => {
        const event = eventsById.get(delivery.eventId);
        return event ? { delivery, event } : null;
      })
      .filter((item): item is ClaimedOutboxDelivery => item !== null);
  }

  async markDeliveryDispatchedCas(
    tx: DatabaseTransaction,
    deliveryId: string,
    expectedGeneration: number,
    leaseUntil: Date,
    dbNow: Date,
  ): Promise<boolean> {
    const updated = await tx
      .update(outboxDeliveries)
      .set({
        state: 'dispatched',
        leaseOwner: null,
        leaseUntil,
        lastDispatchedAt: dbNow,
        lastErrorCode: null,
        updatedAt: dbNow,
      })
      .where(
        and(
          eq(outboxDeliveries.id, deliveryId),
          eq(outboxDeliveries.state, 'dispatching'),
          eq(outboxDeliveries.generation, expectedGeneration),
        ),
      )
      .returning({ id: outboxDeliveries.id });

    return updated.length === 1;
  }

  async markDeliveriesDispatchedBatchCas(
    tx: DatabaseTransaction,
    entries: readonly {
      deliveryId: string;
      expectedGeneration: number;
      leaseUntil: Date;
    }[],
    dbNow: Date,
  ): Promise<string[]> {
    if (entries.length === 0) return [];
    // Lock multi-row outbox_deliveries updates in deterministic ID order.
    const sorted = [...entries].sort((a, b) =>
      a.deliveryId < b.deliveryId ? -1 : a.deliveryId > b.deliveryId ? 1 : 0,
    );
    const values = sql.join(
      sorted.map(
        (entry) =>
          sql`(${entry.deliveryId}::uuid, ${entry.expectedGeneration}::integer, ${entry.leaseUntil}::timestamptz)`,
      ),
      sql`, `,
    );
    const result = await tx.execute<{ id: string }>(sql`
      update ${outboxDeliveries} as d
      set state = 'dispatched',
          lease_owner = null,
          lease_until = v.lease_until,
          last_dispatched_at = ${dbNow},
          last_error_code = null,
          updated_at = ${dbNow}
      from (values ${values}) as v(id, generation, lease_until)
      where d.id = v.id
        and d.state = 'dispatching'
        and d.generation = v.generation
      returning d.id
    `);
    return result.rows.map((row) => row.id);
  }

  async rescheduleDispatchFailureCas(
    tx: DatabaseTransaction,
    deliveryId: string,
    expectedGeneration: number,
    nextAttemptAt: Date,
    errorCode: string,
    dbNow: Date,
  ): Promise<boolean> {
    const updated = await tx
      .update(outboxDeliveries)
      .set({
        state: 'pending',
        leaseOwner: null,
        leaseUntil: null,
        nextAttemptAt,
        lastErrorCode: errorCode,
        updatedAt: dbNow,
      })
      .where(
        and(
          eq(outboxDeliveries.id, deliveryId),
          eq(outboxDeliveries.state, 'dispatching'),
          eq(outboxDeliveries.generation, expectedGeneration),
        ),
      )
      .returning({ id: outboxDeliveries.id });

    return updated.length === 1;
  }

  async repairExpiredLeases(
    tx: DatabaseTransaction,
    limit: number,
  ): Promise<number> {
    const dbNow = await this.readDatabaseTime(tx);
    const expired = await tx
      .select({ id: outboxDeliveries.id })
      .from(outboxDeliveries)
      .where(
        and(
          inArray(outboxDeliveries.state, [
            'dispatching',
            'dispatched',
            'processing',
          ]),
          isNotNull(outboxDeliveries.leaseUntil),
          lte(outboxDeliveries.leaseUntil, dbNow),
        ),
      )
      .orderBy(asc(outboxDeliveries.leaseUntil), asc(outboxDeliveries.id))
      .limit(limit)
      .for('update', { skipLocked: true });

    if (expired.length === 0) {
      return 0;
    }

    const updated = await tx
      .update(outboxDeliveries)
      .set({
        state: 'pending',
        leaseOwner: null,
        leaseUntil: null,
        nextAttemptAt: dbNow,
        generation: sql`${outboxDeliveries.generation} + 1`,
        lastErrorCode: 'delivery_lease_expired',
        updatedAt: dbNow,
      })
      .where(
        inArray(
          outboxDeliveries.id,
          expired.map((row) => row.id),
        ),
      )
      .returning({ id: outboxDeliveries.id });

    return updated.length;
  }

  async lockDeliveryWithEvent(
    tx: DatabaseTransaction,
    deliveryId: string,
  ): Promise<ClaimedOutboxDelivery | null> {
    const [delivery] = await tx
      .select()
      .from(outboxDeliveries)
      .where(eq(outboxDeliveries.id, deliveryId))
      .for('update');
    if (!delivery) {
      return null;
    }
    const [event] = await tx
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.id, delivery.eventId));
    if (!event) {
      return null;
    }
    return { delivery, event };
  }

  async hasInboxMessage(
    tx: DatabaseTransaction,
    consumer: string,
    eventId: string,
  ): Promise<boolean> {
    const rows = await tx
      .select({ eventId: inboxMessages.eventId })
      .from(inboxMessages)
      .where(
        and(
          eq(inboxMessages.consumer, consumer),
          eq(inboxMessages.eventId, eventId),
        ),
      )
      .limit(1);
    return rows.length === 1;
  }

  async tryInsertInbox(
    tx: DatabaseTransaction,
    consumer: string,
    eventId: string,
    deliveryId: string,
    dbNow: Date,
  ): Promise<boolean> {
    const inserted = await tx
      .insert(inboxMessages)
      .values({
        consumer,
        eventId,
        deliveryId,
        processedAt: dbNow,
      })
      .onConflictDoNothing({
        target: [inboxMessages.consumer, inboxMessages.eventId],
      })
      .returning({ eventId: inboxMessages.eventId });

    return inserted.length === 1;
  }

  async markDeliveryCompletedCas(
    tx: DatabaseTransaction,
    deliveryId: string,
    expectedGeneration: number,
    dbNow: Date,
  ): Promise<boolean> {
    const updated = await tx
      .update(outboxDeliveries)
      .set({
        state: 'completed',
        leaseOwner: null,
        leaseUntil: null,
        completedAt: dbNow,
        lastErrorCode: null,
        updatedAt: dbNow,
      })
      .where(
        and(
          eq(outboxDeliveries.id, deliveryId),
          eq(outboxDeliveries.generation, expectedGeneration),
          inArray(outboxDeliveries.state, [
            'pending',
            'dispatching',
            'dispatched',
            'processing',
          ]),
        ),
      )
      .returning({ id: outboxDeliveries.id });

    return updated.length === 1;
  }

  async rescheduleDeliveryCas(
    tx: DatabaseTransaction,
    deliveryId: string,
    expectedGeneration: number,
    availableAt: Date,
    dbNow: Date,
  ): Promise<boolean> {
    const updated = await tx
      .update(outboxDeliveries)
      .set({
        state: 'pending',
        availableAt,
        nextAttemptAt: availableAt,
        leaseOwner: null,
        leaseUntil: null,
        generation: expectedGeneration + 1,
        lastErrorCode: null,
        updatedAt: dbNow,
      })
      .where(
        and(
          eq(outboxDeliveries.id, deliveryId),
          eq(outboxDeliveries.generation, expectedGeneration),
          inArray(outboxDeliveries.state, [
            'pending',
            'dispatching',
            'dispatched',
            'processing',
          ]),
        ),
      )
      .returning({ id: outboxDeliveries.id });

    return updated.length === 1;
  }

  async recordProcessingFailureCas(
    tx: DatabaseTransaction,
    deliveryId: string,
    expectedGeneration: number,
    maxProcessAttempts: number,
    computeNextAttemptAt: (nextAttempts: number, dbNow: Date) => Date,
    errorCode: string,
    forceDeadLetter = false,
  ): Promise<{
    state: 'dead_lettered' | 'pending' | 'stale';
    attempts: number;
  }> {
    const [delivery] = await tx
      .select()
      .from(outboxDeliveries)
      .where(eq(outboxDeliveries.id, deliveryId))
      .for('update');

    if (
      !delivery ||
      delivery.generation !== expectedGeneration ||
      delivery.state === 'completed' ||
      delivery.state === 'dead_lettered'
    ) {
      return { state: 'stale', attempts: delivery?.processAttempts ?? 0 };
    }

    const dbNow = await this.readDatabaseTime(tx);
    const nextAttempts = delivery.processAttempts + 1;
    const deadLetter = forceDeadLetter || nextAttempts >= maxProcessAttempts;

    if (deadLetter) {
      await tx
        .update(outboxDeliveries)
        .set({
          state: 'dead_lettered',
          processAttempts: nextAttempts,
          leaseOwner: null,
          leaseUntil: null,
          deadLetteredAt: dbNow,
          lastErrorCode: errorCode,
          updatedAt: dbNow,
        })
        .where(eq(outboxDeliveries.id, deliveryId));
      return { state: 'dead_lettered', attempts: nextAttempts };
    }

    await tx
      .update(outboxDeliveries)
      .set({
        state: 'pending',
        processAttempts: nextAttempts,
        generation: delivery.generation + 1,
        nextAttemptAt: computeNextAttemptAt(nextAttempts, dbNow),
        leaseOwner: null,
        leaseUntil: null,
        lastErrorCode: errorCode,
        updatedAt: dbNow,
      })
      .where(eq(outboxDeliveries.id, deliveryId));

    return { state: 'pending', attempts: nextAttempts };
  }

  readDeliveryById(
    executor: DatabaseExecutor,
    deliveryId: string,
  ): Promise<OutboxDeliveryRow | null> {
    return executor
      .select()
      .from(outboxDeliveries)
      .where(eq(outboxDeliveries.id, deliveryId))
      .then((rows) => rows[0] ?? null);
  }

  listDeliveriesByEventId(
    executor: DatabaseExecutor,
    eventId: string,
  ): Promise<OutboxDeliveryRow[]> {
    return executor
      .select()
      .from(outboxDeliveries)
      .where(eq(outboxDeliveries.eventId, eventId))
      .orderBy(asc(outboxDeliveries.consumer));
  }

  async listDeadLetters(executor: DatabaseExecutor, limit = 50) {
    return executor
      .select({
        deliveryId: outboxDeliveries.id,
        eventId: outboxDeliveries.eventId,
        eventType: outboxEvents.eventType,
        aggregateType: outboxEvents.aggregateType,
        aggregateId: outboxEvents.aggregateId,
        consumer: outboxDeliveries.consumer,
        queueName: outboxDeliveries.queueName,
        processAttempts: outboxDeliveries.processAttempts,
        generation: outboxDeliveries.generation,
        lastErrorCode: outboxDeliveries.lastErrorCode,
        deadLetteredAt: outboxDeliveries.deadLetteredAt,
      })
      .from(outboxDeliveries)
      .innerJoin(outboxEvents, eq(outboxDeliveries.eventId, outboxEvents.id))
      .where(eq(outboxDeliveries.state, 'dead_lettered'))
      .orderBy(desc(outboxDeliveries.deadLetteredAt), desc(outboxDeliveries.id))
      .limit(limit);
  }

  async replayDeadLetter(
    tx: DatabaseTransaction,
    auditId: string,
    deliveryId: string,
    actor: string,
    reason: string,
  ): Promise<{
    delivery: OutboxDeliveryRow;
    audit: OutboxDeadLetterAuditRow;
  } | null> {
    const [delivery] = await tx
      .select()
      .from(outboxDeliveries)
      .where(eq(outboxDeliveries.id, deliveryId))
      .for('update');
    if (!delivery || delivery.state !== 'dead_lettered') {
      return null;
    }

    const dbNow = await this.readDatabaseTime(tx);
    const previousGeneration = delivery.generation;
    const newGeneration = previousGeneration + 1;

    const [updated] = await tx
      .update(outboxDeliveries)
      .set({
        state: 'pending',
        availableAt: dbNow,
        nextAttemptAt: dbNow,
        processAttempts: 0,
        leaseOwner: null,
        leaseUntil: null,
        generation: newGeneration,
        deadLetteredAt: null,
        lastErrorCode: null,
        updatedAt: dbNow,
      })
      .where(eq(outboxDeliveries.id, deliveryId))
      .returning();

    const [audit] = await tx
      .insert(outboxDeadLetterAudits)
      .values({
        id: auditId,
        deliveryId,
        actor,
        reason,
        previousGeneration,
        newGeneration,
        replayedAt: dbNow,
      })
      .returning();

    return {
      delivery: updated!,
      audit: audit!,
    };
  }

  async getDiagnosticsSummary(executor: DatabaseExecutor): Promise<{
    countsByState: Record<string, number>;
    oldestOutstandingAgeMs: number | null;
  }> {
    const stateCounts = await executor.execute<{
      state: string;
      count: string;
    }>(
      sql`select state, count(*)::text as count from outbox_deliveries group by state`,
    );

    const oldest = await executor.execute<{ age_ms: string | null }>(
      sql`select extract(epoch from (clock_timestamp() - min(created_at))) * 1000 as age_ms from outbox_deliveries where state in ('pending', 'dispatching', 'dispatched', 'processing')`,
    );

    const countsByState: Record<string, number> = {};
    for (const row of stateCounts.rows) {
      countsByState[row.state] = Number(row.count);
    }

    const rawAge = oldest.rows[0]?.age_ms;
    return {
      countsByState,
      oldestOutstandingAgeMs:
        rawAge !== null && rawAge !== undefined
          ? Math.max(0, Math.round(Number(rawAge)))
          : null,
    };
  }

  /**
   * Read-only outbox backlog snapshot, classified exactly like the relay and
   * repair loops select work (PostgreSQL time):
   * - due: `pending` with `next_attempt_at` reached (claimable by the relay;
   *   future `available_at` work is dispatched early as a delayed job)
   * - backoff: `pending` waiting for `next_attempt_at`
   * - scheduled: `dispatched` delayed job whose `available_at` is in the future
   * - in_flight: dispatching/dispatched/processing with a live lease
   * - lease_expired: active state whose lease expired (repair-eligible)
   * - dead_lettered
   * Each count is capped at `cap + 1` rows (caller reports truncation); the
   * oldest ages come from separate index-ordered lookups, so the cap never
   * hides the oldest item.
   */
  async observeBacklog(
    executor: DatabaseExecutor,
    cap: number,
  ): Promise<{
    counts: Record<OutboxBacklogState, number>;
    oldestDueAgeSeconds: number | null;
    oldestOverdueDeliveryAgeSeconds: number | null;
    oldestExpiredLeaseAgeSeconds: number | null;
  }> {
    const limit = cap + 1;
    const result = await executor.execute<Record<string, string | null>>(sql`
      with t as (select clock_timestamp() as now)
      select
        (select count(*) from (select 1 from outbox_deliveries, t where state = 'pending' and next_attempt_at <= t.now limit ${limit}) x)::text as due,
        (select count(*) from (select 1 from outbox_deliveries, t where state = 'pending' and next_attempt_at > t.now limit ${limit}) x)::text as backoff,
        (select count(*) from (select 1 from outbox_deliveries, t where state = 'dispatched' and available_at > t.now and (lease_until is null or lease_until > t.now) limit ${limit}) x)::text as scheduled,
        (select count(*) from (select 1 from outbox_deliveries, t where state in ('dispatching', 'dispatched', 'processing') and (lease_until is null or lease_until > t.now) and not (state = 'dispatched' and available_at > t.now) limit ${limit}) x)::text as in_flight,
        (select count(*) from (select 1 from outbox_deliveries, t where state in ('dispatching', 'dispatched', 'processing') and lease_until <= t.now limit ${limit}) x)::text as lease_expired,
        (select count(*) from (select 1 from outbox_deliveries where state = 'dead_lettered' limit ${limit}) x)::text as dead_lettered,
        (select extract(epoch from t.now - d.next_attempt_at) from outbox_deliveries d, t where d.state = 'pending' and d.next_attempt_at <= t.now order by d.next_attempt_at asc limit 1)::text as oldest_due_s,
        (select extract(epoch from t.now - d.available_at) from outbox_deliveries d, t where d.state in ('pending', 'dispatching', 'dispatched', 'processing') and d.available_at <= t.now order by d.available_at asc limit 1)::text as oldest_overdue_s,
        (select extract(epoch from t.now - d.lease_until) from outbox_deliveries d, t where d.state in ('dispatching', 'dispatched', 'processing') and d.lease_until <= t.now order by d.lease_until asc limit 1)::text as oldest_expired_s
    `);
    const row = result.rows[0] ?? {};
    const age = (value: string | null | undefined) =>
      value === null || value === undefined ? null : Math.max(0, Number(value));
    return {
      counts: {
        due: Number(row.due ?? 0),
        backoff: Number(row.backoff ?? 0),
        scheduled: Number(row.scheduled ?? 0),
        in_flight: Number(row.in_flight ?? 0),
        lease_expired: Number(row.lease_expired ?? 0),
        dead_lettered: Number(row.dead_lettered ?? 0),
      },
      oldestDueAgeSeconds: age(row.oldest_due_s),
      oldestOverdueDeliveryAgeSeconds: age(row.oldest_overdue_s),
      oldestExpiredLeaseAgeSeconds: age(row.oldest_expired_s),
    };
  }
}

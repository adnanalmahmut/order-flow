import { Injectable } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, asc, desc, eq, inArray, isNotNull, lte, sql } from 'drizzle-orm';
import type {
  Database,
  DatabaseExecutor,
  DatabaseTransaction,
} from '../../infrastructure/database/database.types.js';
import { serializable } from '../../infrastructure/database/serializable.js';
import {
  inboxMessages,
  outboxDeadLetterAudits,
  outboxDeliveries,
  outboxEvents,
} from './messaging.tables.js';

export type OutboxEventRow = typeof outboxEvents.$inferSelect;
export type OutboxDeliveryRow = typeof outboxDeliveries.$inferSelect;
export type InboxMessageRow = typeof inboxMessages.$inferSelect;
export type OutboxDeadLetterAuditRow =
  typeof outboxDeadLetterAudits.$inferSelect;

/** Upper bound for backlog counts reported by observations. */
export const BACKLOG_COUNT_LIMIT = 10000;

export interface ClaimedOutboxDelivery {
  delivery: OutboxDeliveryRow;
  event: OutboxEventRow;
}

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
    return serializable(this.db, work, 'messaging');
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
   * Read-only backlog snapshot evaluated with PostgreSQL time. Counts are
   * capped by a LIMIT so a large backlog cannot turn observation into an
   * unbounded scan; the partial due/DLQ indexes serve every predicate.
   * Future-scheduled (available_at) and backing-off (next_attempt_at)
   * deliveries are not eligible.
   */
  async observeBacklog(executor: DatabaseExecutor): Promise<{
    eligible: number;
    oldestEligibleAgeSeconds: number;
    deadLettered: number;
  }> {
    const result = await executor.execute<{
      eligible: string;
      oldest_age_s: string | null;
      dead_lettered: string;
    }>(sql`
      with eligible as (
        select greatest(available_at, next_attempt_at) as eligible_since
        from outbox_deliveries
        where state = 'pending'
          and available_at <= clock_timestamp()
          and next_attempt_at <= clock_timestamp()
        limit ${BACKLOG_COUNT_LIMIT}
      )
      select
        (select count(*) from eligible)::text as eligible,
        (select extract(epoch from clock_timestamp() - min(eligible_since)) from eligible)::text as oldest_age_s,
        (select count(*) from (
          select 1 from outbox_deliveries where state = 'dead_lettered' limit ${BACKLOG_COUNT_LIMIT}
        ) d)::text as dead_lettered
    `);
    const row = result.rows[0];
    return {
      eligible: Number(row?.eligible ?? 0),
      oldestEligibleAgeSeconds: Math.max(0, Number(row?.oldest_age_s ?? 0)),
      deadLettered: Number(row?.dead_lettered ?? 0),
    };
  }
}

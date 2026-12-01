# ADR 0018: Transactional Outbox and Idempotent Consumer Inbox

## Context

Direct Redis publishing inside business transactions can either leak events when PostgreSQL rolls back or drop work when Redis is unreachable. OrderFlow requires durable, transactionally consistent domain event publication, at-least-once BullMQ transport, recovery across Redis restarts or key loss, and idempotent consumer processing without holding database locks across external network calls.

## Decision

1. **Transactional Outbox (`outbox_events`, `outbox_deliveries`):** Domain services append immutable typed events (`outbox_events`) and finite explicitly routed delivery records (`outbox_deliveries`, unique per `(event_id, consumer)`) inside the caller's PostgreSQL transaction via `OutboxService.publishInTx`. Business transactions never talk to Redis directly.
2. **Fenced Relay & PostgreSQL Repair Scanner (`OutboxRelayService`):** The relay claims due `pending` deliveries with `FOR UPDATE SKIP LOCKED`, increments `generation`, enqueues deterministic BullMQ jobs (`del--<deliveryId>--g<generation>`, `attempts: 1`) outside the transaction, and compares-and-sets `state = 'dispatched'`. Redis outages leave rows durably `pending` with bounded `dispatch_attempts` backoff. `repairStuckDeliveries` reclaims expired `dispatching`/`dispatched`/`processing` leases by incrementing `generation` and returning them to `pending`, reconstructing lost Redis jobs and bypassing retained terminal BullMQ job IDs.
3. **Transactional Inbox (`inbox_messages` & `InboxService`):** Database-only consumers lock the delivery, validate `generation`, check/insert `(consumer, event_id)` into `inbox_messages`, execute the domain handler, and commit `state = 'completed'` atomically. Early deliveries reschedule without inserting into `inbox_messages`. Handler errors roll back both business writes and `inbox_messages`, advancing `process_attempts` toward `dead_lettered` with bounded backoff.
4. **Restricted Dead-Letter Replay (`outbox_dead_letter_audits` & `messaging.cli.ts`):** Dead-lettered deliveries are inspected and replayed strictly by exact delivery ID with an explicit actor and reason via the local operator CLI (`pnpm messaging:dlq:list`, `pnpm messaging:dlq:replay`), preserving event identity, Inbox protection, and payment safety invariants without exposing HTTP replay endpoints.

## Consequences

Transport delivery is at-least-once while database consumer effects are idempotent per `(consumer, event_id)`. External payment mutations continue to use their own durable operation and receipt state machines (`payment_gateway_operations`, `payment_provider_events`) rather than holding transactions open across provider calls.

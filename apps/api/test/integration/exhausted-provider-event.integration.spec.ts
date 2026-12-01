import { randomUUID } from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test, type TestingModule } from '@nestjs/testing';
import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import {
  PAYMENT_GATEWAY,
  type PaymentGateway,
} from '../../src/modules/payments/gateways/payment-gateway.contract.js';
import {
  SIMULATED_GATEWAY_STORE,
  SimulatedGatewayStore,
} from '../../src/modules/payments/gateways/simulated.gateway.js';
import { PaymentReconciliationService } from '../../src/modules/payments/payment-reconciliation.service.js';
import { PaymentsRepository } from '../../src/modules/payments/payments.repository.js';
import { PaymentsService } from '../../src/modules/payments/payments.service.js';
import { paymentProviderEvents } from '../../src/modules/payments/payments.tables.js';

const MAX_ATTEMPTS = 3;
const originalEnv = { ...process.env };
let mod: TestingModule;
let db: Database;

beforeAll(async () => {
  process.env.PAYMENTS_PROVIDER = 'simulated';
  process.env.PAYMENTS_MAX_RETRY_ATTEMPTS = String(MAX_ATTEMPTS);
  mod = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(SIMULATED_GATEWAY_STORE)
    .useValue(new SimulatedGatewayStore('sim_default'))
    .compile();
  db = mod.get(getDrizzleToken());
});

afterAll(async () => {
  await mod?.close();
  process.env = { ...originalEnv };
});

it('escalates an exhausted, expired event claim to review once instead of re-occupying due-work batches', async () => {
  const gateway = mod.get<PaymentGateway>(PAYMENT_GATEWAY);
  const repository = mod.get(PaymentsRepository);
  const eventId = randomUUID();
  const providerObjectId = `pi_sim_${randomUUID()}`;
  const providerEventId = `evt_exhausted_${randomUUID()}`;
  // State left by a worker that crashed after recording the final permitted
  // attempt: still `failed`, due, and holding an expired claim.
  await db.insert(paymentProviderEvents).values({
    id: eventId,
    provider: gateway.provider,
    providerScope: gateway.providerScope,
    providerEventId,
    eventType: 'payment_intent.succeeded',
    providerObjectType: 'payment_intent',
    providerObjectId,
    processingStatus: 'failed',
    attemptCount: MAX_ATTEMPTS,
    lastErrorCode: 'PROVIDER_TIMEOUT',
    eventFenceToken: 4,
    eventClaimUntil: new Date(Date.now() - 60_000),
    nextAttemptAt: new Date(Date.now() - 60_000),
  });
  const due = () => repository.listDuePendingEventIds(repository.executor, 100);
  expect(await due()).toContain(eventId);

  const providerRead = vi.spyOn(gateway, 'retrievePaymentIntent');
  try {
    expect(await mod.get(PaymentsService).processRecordedEvent(eventId)).toBe(
      false,
    );
    // Subsequent scheduler passes no longer see it.
    expect(await due()).not.toContain(eventId);
    // Even after any lease would have expired again, it stays out of batches.
    await db
      .update(paymentProviderEvents)
      .set({ eventClaimUntil: new Date(Date.now() - 60_000) })
      .where(
        and(
          eq(paymentProviderEvents.id, eventId),
          isNotNull(paymentProviderEvents.eventClaimUntil),
        ),
      );
    expect(await due()).not.toContain(eventId);
    await mod.get(PaymentReconciliationService).runSweep();
    expect(await due()).not.toContain(eventId);
    // The provider was never called for this event and no budget was reset.
    // (The sweep may legitimately read other suites' payments.)
    expect(
      providerRead.mock.calls.filter(
        ([input]) => input.providerPaymentId === providerObjectId,
      ),
    ).toHaveLength(0);
  } finally {
    providerRead.mockRestore();
  }

  const [row] = await db
    .select()
    .from(paymentProviderEvents)
    .where(eq(paymentProviderEvents.id, eventId));
  expect(row).toMatchObject({
    processingStatus: 'review_required',
    lastErrorCode: 'PROVIDER_EVENT_ATTEMPTS_EXHAUSTED',
    attemptCount: MAX_ATTEMPTS,
    providerEventId,
    eventType: 'payment_intent.succeeded',
    eventClaimUntil: null,
    nextAttemptAt: null,
    processedAt: null,
  });

  // A claim that still has budget is not escalated.
  const healthyId = randomUUID();
  await db.insert(paymentProviderEvents).values({
    id: healthyId,
    provider: gateway.provider,
    providerScope: gateway.providerScope,
    providerEventId: `evt_budget_${randomUUID()}`,
    eventType: 'payment_intent.processing',
    providerObjectType: 'payment_intent',
    providerObjectId: `pi_sim_${randomUUID()}`,
    processingStatus: 'failed',
    attemptCount: MAX_ATTEMPTS - 1,
    eventClaimUntil: new Date(Date.now() - 60_000),
  });
  const [claimed] = await db
    .update(paymentProviderEvents)
    .set({
      eventFenceToken: sql`${paymentProviderEvents.eventFenceToken} + 1`,
      eventClaimUntil: new Date(Date.now() + 60_000),
    })
    .where(eq(paymentProviderEvents.id, healthyId))
    .returning();
  expect(
    await repository.escalateExhaustedEventClaim(claimed!, MAX_ATTEMPTS),
  ).toBeNull();
});

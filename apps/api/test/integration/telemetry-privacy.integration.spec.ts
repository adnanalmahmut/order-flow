import { randomUUID } from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test, type TestingModule } from '@nestjs/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import { runTransactionWithRetry } from '../../src/infrastructure/database/transaction-retry.js';
import { user } from '../../src/infrastructure/database/schema/auth.schema.js';
import {
  SPAN,
  withSpan,
} from '../../src/infrastructure/observability/telemetry.tracing.js';
import { InventoryFacade } from '../../src/modules/inventory/inventory.facade.js';
import { InventoryService } from '../../src/modules/inventory/inventory.service.js';
import { OrdersFacade } from '../../src/modules/orders/orders.facade.js';
import {
  PAYMENT_GATEWAY,
  type PaymentGateway,
} from '../../src/modules/payments/gateways/payment-gateway.contract.js';
import {
  SIMULATED_GATEWAY_STORE,
  SimulatedGatewayStore,
} from '../../src/modules/payments/gateways/simulated.gateway.js';
import { PaymentsService } from '../../src/modules/payments/payments.service.js';
import { installInMemoryTracing } from '../support/in-memory-tracing.js';
import { seedProduct } from '../support/product-fixture.js';
import { seedStore } from '../support/store-fixture.js';

// Opaque: matches no secret pattern, so only the structural policy can stop it.
const MARKER = 'zqOpaqueMarker7Kd9';
const originalEnv = { ...process.env };
let tracing: ReturnType<typeof installInMemoryTracing>;
let app: TestingModule;
let db: Database;

beforeAll(async () => {
  tracing = installInMemoryTracing();
  process.env = {
    ...originalEnv,
    PAYMENTS_PROVIDER: 'simulated',
    LOG_LEVEL: 'info',
    LOG_PRETTY: 'false',
  };
  app = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(SIMULATED_GATEWAY_STORE)
    .useValue(new SimulatedGatewayStore('sim_default'))
    .compile();
  await app.init();
  db = app.get(getDrizzleToken());
});

afterAll(async () => {
  await app?.close();
  await tracing.uninstall();
  process.env = { ...originalEnv };
});

function exported(): string {
  return JSON.stringify({
    spans: tracing.spans().map((s) => ({
      name: s.name,
      status: s.status,
      attributes: s.attributes,
      events: s.events,
    })),
    logs: tracing.logRecords.map((r) => ({
      body: r.body,
      attributes: r.attributes,
    })),
  });
}

it('exports only a classification for database errors carrying user input', async () => {
  await expect(
    withSpan(SPAN.workerRepair, () =>
      runTransactionWithRetry(
        db,
        (tx) => tx.execute(sql`select ${MARKER}::uuid`),
        { scope: 'messaging', exhaustedMessage: 'x' },
      ),
    ),
  ).rejects.toThrow();
  const failed = tracing.byName('db.transaction').at(-1)!;
  expect(failed.attributes['error.type']).toMatch(/^[A-Za-z0-9_.:-]+$/);
  expect(exported()).not.toContain(MARKER);
});

it('exports no provider error text from gateway spans or bridged logs', async () => {
  const customer = randomUUID();
  const owner = randomUUID();
  for (const [id, prefix] of [
    [customer, 'customer'],
    [owner, 'owner'],
  ] as const) {
    await db.insert(user).values({
      id,
      name: prefix,
      email: `${prefix}-${id}@privacy.test`,
      emailVerified: true,
    });
  }
  const store = await seedStore(db, owner, 'active');
  const product = await seedProduct(db, store, 900);
  await app
    .get(InventoryService)
    .adjust(store.organizationId, product.id, owner, {
      type: 'increase',
      quantity: 2,
      operationId: randomUUID(),
    });
  const orders = app.get(OrdersFacade);
  const checkout = await db.transaction(async (tx) => {
    const dbNow = await orders.readDatabaseTime(tx);
    const created = await orders.createPendingCheckout(tx, {
      customerUserId: customer,
      sourceCartId: randomUUID(),
      sourceCartRevision: 1,
      idempotencyKey: randomUUID(),
      requestFingerprint: `fp-${randomUUID()}`,
      totalAmountMinor: 900,
      currency: 'USD',
      reservationExpiresAt: new Date(dbNow.getTime() + 15 * 60_000),
      createdAt: dbNow,
      storeOrders: [
        {
          organizationId: store.organizationId,
          storeId: store.id,
          storeNameSnapshot: store.name,
          storeSlugSnapshot: store.slug,
          subtotalMinor: 900,
          items: [
            {
              productId: product.id,
              productNameSnapshot: product.name,
              skuSnapshot: product.sku,
              unitPriceMinor: 900,
              quantity: 1,
              lineTotalMinor: 900,
            },
          ],
        },
      ],
    });
    const items = await orders.readOrderItems(tx, created.id);
    await app.get(InventoryFacade).reserveForCheckout(tx, {
      checkoutId: created.id,
      actorUserId: customer,
      items: items.map((i) => ({
        orderItemId: i.id,
        productId: i.productId,
        organizationId: i.organizationId,
        storeId: i.storeId,
        quantity: i.quantity,
      })),
    });
    return created;
  });

  const gateway = app.get<PaymentGateway>(PAYMENT_GATEWAY);
  const spy = vi
    .spyOn(gateway, 'createPaymentIntent')
    .mockRejectedValueOnce(
      new Error(`{"error":{"message":"No such customer: '${MARKER}'"}}`),
    );
  try {
    await app.get(PaymentsService).initiatePayment(customer, checkout.id);
  } catch {
    // The outcome depends on recovery policy; telemetry content is what matters.
  } finally {
    spy.mockRestore();
  }

  const gatewaySpan = tracing.byName('payment.gateway.execute').at(-1)!;
  expect(gatewaySpan.attributes['orderflow.gateway.outcome']).toBe('failure');
  expect(tracing.logRecords.length).toBeGreaterThan(0);
  expect(exported()).not.toContain(MARKER);
  expect(exported()).not.toContain('No such customer');
});

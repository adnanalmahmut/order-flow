import { randomUUID } from 'node:crypto';
import { Test } from '@nestjs/testing';
import { Redis } from 'ioredis';
import { expect, it } from 'vitest';
import { WorkerModule } from '../../src/worker.module.js';
import { SimulatedGatewayHttpServer } from '../support/simulated-gateway-server.js';
import {
  applyMigrationsAfter,
  checkUpgrade,
  seedUpgradeProduct,
} from '../support/upgrade-database.js';

async function waitUntil(
  check: () => Promise<boolean>,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for ${label} within ${timeoutMs}ms`);
}

it('recovers historical pending checkouts, payment retries, events, refunds, and admin verifications after upgrading without resetting retry budgets', async () => {
  const originalEnv = { ...process.env };
  const simServer = new SimulatedGatewayHttpServer('sim_upgrade');
  const simUrl = await simServer.start();
  const prefix = `orderflow_upg_${randomUUID().slice(0, 8)}`;

  const checkout1Id = '00000000-0000-4000-8000-000000000901';
  const checkout2Id = '00000000-0000-4000-8000-000000000902';
  const checkout3Id = '00000000-0000-4000-8000-000000000903';
  const checkout4Id = '00000000-0000-4000-8000-000000000904';
  const checkout5Id = '00000000-0000-4000-8000-000000000905';

  const payment2Id = '00000000-0000-4000-8000-000000000912';
  const payment3Id = '00000000-0000-4000-8000-000000000913';
  const payment4Id = '00000000-0000-4000-8000-000000000914';
  const payment5Id = '00000000-0000-4000-8000-000000000915';
  const op2Id = '00000000-0000-4000-8000-000000000922';
  const evt3Id = '00000000-0000-4000-8000-000000000933';
  const refund4Id = '00000000-0000-4000-8000-000000000944';

  const pi3Id = 'pi_sim_upg_3';
  const pi4Id = 'pi_sim_upg_4';
  const pi5Id = 'pi_sim_upg_5';
  const re4Id = 're_sim_upg_4';

  simServer.store.intents.set(pi3Id, {
    providerScope: 'sim_upgrade',
    providerPaymentId: pi3Id,
    collectionStatus: 'captured',
    amountMinor: 300,
    capturedAmountMinor: 300,
    currency: 'usd',
    paymentMethodType: 'card',
    captureMethod: 'automatic',
    liveMode: false,
    correlationPaymentId: payment3Id,
    correlationCheckoutId: checkout3Id,
    clientSecret: 'cs_sim_upg_3',
    lastErrorCode: null,
    observedAt: new Date(),
  });
  simServer.store.intents.set(pi4Id, {
    providerScope: 'sim_upgrade',
    providerPaymentId: pi4Id,
    collectionStatus: 'captured',
    amountMinor: 300,
    capturedAmountMinor: 300,
    currency: 'usd',
    paymentMethodType: 'card',
    captureMethod: 'automatic',
    liveMode: false,
    correlationPaymentId: payment4Id,
    correlationCheckoutId: checkout4Id,
    clientSecret: 'cs_sim_upg_4',
    lastErrorCode: null,
    observedAt: new Date(),
  });
  simServer.store.intents.set(pi5Id, {
    providerScope: 'sim_upgrade',
    providerPaymentId: pi5Id,
    collectionStatus: 'captured',
    amountMinor: 300,
    capturedAmountMinor: 300,
    currency: 'usd',
    paymentMethodType: 'card',
    captureMethod: 'automatic',
    liveMode: false,
    correlationPaymentId: payment5Id,
    correlationCheckoutId: checkout5Id,
    clientSecret: 'cs_sim_upg_5',
    lastErrorCode: null,
    observedAt: new Date(),
  });
  simServer.store.refunds.set(re4Id, {
    providerScope: 'sim_upgrade',
    providerRefundId: re4Id,
    providerPaymentId: pi4Id,
    status: 'succeeded',
    amountMinor: 300,
    currency: 'usd',
    liveMode: false,
    correlationPaymentId: payment4Id,
    correlationRefundId: refund4Id,
    correlationCheckoutId: checkout4Id,
    compensationReason: 'checkout_cancelled',
    failureCode: null,
    observedAt: new Date(),
  });

  try {
    await checkUpgrade(
      'distributed_processing_upgrade',
      '20261201195438_distributed_processing_hardening',
      async (pool) => {
        await seedUpgradeProduct(pool);
        await pool.query(`
          INSERT INTO inventory_items(product_id, organization_id, store_id, on_hand, reserved)
          VALUES ('00000000-0000-4000-8000-000000000003', 'upgrade-org', '00000000-0000-4000-8000-000000000001', 10, 2);

          -- 1. Historical expired pending_payment checkout with held inventory reservation (pre-outbox).
          INSERT INTO checkouts(
            id, customer_user_id, source_cart_id, source_cart_revision,
            idempotency_key, request_fingerprint, total_amount_minor,
            reservation_expires_at, created_at, updated_at
          ) VALUES (
            '${checkout1Id}', 'upgrade-owner', '00000000-0000-4000-8000-000000000951', 1,
            '00000000-0000-4000-8000-000000000961', 'fp-upg-1', 300,
            now() - interval '5 minutes', now() - interval '20 minutes', now() - interval '20 minutes'
          );
          INSERT INTO store_orders(
            id, checkout_id, organization_id, store_id,
            store_name_snapshot, store_slug_snapshot, subtotal_minor
          ) VALUES (
            '00000000-0000-4000-8000-000000000971', '${checkout1Id}',
            'upgrade-org', '00000000-0000-4000-8000-000000000001',
            'Market', 'market', 300
          );
          INSERT INTO order_items(
            id, store_order_id, checkout_id, organization_id, store_id, product_id,
            product_name_snapshot, sku_snapshot, unit_price_minor, quantity, line_total_minor
          ) VALUES (
            '00000000-0000-4000-8000-000000000981', '00000000-0000-4000-8000-000000000971',
            '${checkout1Id}', 'upgrade-org', '00000000-0000-4000-8000-000000000001',
            '00000000-0000-4000-8000-000000000003', 'Apple', 'A', 150, 2, 300
          );
          INSERT INTO inventory_reservations(
            id, order_item_id, checkout_id, product_id, organization_id, store_id,
            reserved_quantity, status
          ) VALUES (
            '00000000-0000-4000-8000-000000000991', '00000000-0000-4000-8000-000000000981',
            '${checkout1Id}', '00000000-0000-4000-8000-000000000003',
            'upgrade-org', '00000000-0000-4000-8000-000000000001', 2, 'held'
          );

          -- 2. Historical active checkout with due create_intent op preserving attempt_count = 2.
          INSERT INTO checkouts(
            id, customer_user_id, source_cart_id, source_cart_revision,
            idempotency_key, request_fingerprint, total_amount_minor,
            reservation_expires_at
          ) VALUES (
            '${checkout2Id}', 'upgrade-owner', '00000000-0000-4000-8000-000000000952', 2,
            '00000000-0000-4000-8000-000000000962', 'fp-upg-2', 300,
            now() + interval '15 minutes'
          );
          INSERT INTO payments(
            id, checkout_id, customer_user_id, provider, provider_scope,
            provider_payment_id, expected_amount_minor, collection_status, next_reconcile_at
          ) VALUES (
            '${payment2Id}', '${checkout2Id}', 'upgrade-owner', 'simulated', 'sim_upgrade',
            null, 300, 'provisioning', now() - interval '1 second'
          );
          INSERT INTO payment_gateway_operations(
            id, payment_id, operation_type, idempotency_key, request_fingerprint,
            status, attempt_count, first_attempt_at, next_attempt_at
          ) VALUES (
            '${op2Id}', '${payment2Id}', 'create_intent', 'orderflow:create_intent:${payment2Id}',
            'fp-op-upg-2', 'uncertain', 2, now() - interval '30 seconds', now() - interval '1 second'
          );

          -- 3. Historical expired checkout with unapplied captured payment & pending event.
          INSERT INTO checkouts(
            id, customer_user_id, source_cart_id, source_cart_revision,
            idempotency_key, request_fingerprint, status, total_amount_minor,
            reservation_expires_at, expired_at, created_at, updated_at
          ) VALUES (
            '${checkout3Id}', 'upgrade-owner', '00000000-0000-4000-8000-000000000953', 3,
            '00000000-0000-4000-8000-000000000963', 'fp-upg-3', 'expired', 300,
            now() - interval '5 minutes', now() - interval '5 minutes', now() - interval '20 minutes', now() - interval '5 minutes'
          );
          INSERT INTO payments(
            id, checkout_id, customer_user_id, provider, provider_scope,
            provider_payment_id, expected_amount_minor, collection_status,
            captured_amount_minor, captured_at, next_reconcile_at
          ) VALUES (
            '${payment3Id}', '${checkout3Id}', 'upgrade-owner', 'simulated', 'sim_upgrade',
            '${pi3Id}', 300, 'awaiting_payment', null, null, now() - interval '1 second'
          );
          INSERT INTO payment_provider_events(
            id, provider, provider_scope, provider_event_id, event_type,
            provider_object_type, provider_object_id, payment_id,
            correlation_payment_id, correlation_checkout_id, processing_status,
            attempt_count, next_attempt_at, received_at
          ) VALUES (
            '${evt3Id}', 'simulated', 'sim_upgrade', 'evt_upg_3', 'payment_intent.succeeded',
            'payment_intent', '${pi3Id}', '${payment3Id}',
            '${payment3Id}', '${checkout3Id}', 'received', 0, now() - interval '1 second', now() - interval '1 second'
          );

          -- 4. Historical cancelled checkout with processing refund.
          INSERT INTO checkouts(
            id, customer_user_id, source_cart_id, source_cart_revision,
            idempotency_key, request_fingerprint, status, total_amount_minor,
            reservation_expires_at, cancelled_at, created_at, updated_at
          ) VALUES (
            '${checkout4Id}', 'upgrade-owner', '00000000-0000-4000-8000-000000000954', 4,
            '00000000-0000-4000-8000-000000000964', 'fp-upg-4', 'cancelled', 300,
            now() + interval '15 minutes', now() - interval '5 minutes', now() - interval '20 minutes', now() - interval '5 minutes'
          );
          INSERT INTO payments(
            id, checkout_id, customer_user_id, provider, provider_scope,
            provider_payment_id, expected_amount_minor, collection_status,
            application_status, rejection_reason_code, captured_amount_minor, captured_at,
            next_reconcile_at
          ) VALUES (
            '${payment4Id}', '${checkout4Id}', 'upgrade-owner', 'simulated', 'sim_upgrade',
            '${pi4Id}', 300, 'captured',
            'rejected', 'checkout_cancelled', 300, now() - interval '6 minutes',
            now() - interval '1 second'
          );
          INSERT INTO payment_refunds(
            id, payment_id, provider, provider_scope, provider_refund_id,
            amount_minor, currency, compensation_reason, status
          ) VALUES (
            '${refund4Id}', '${payment4Id}', 'simulated', 'sim_upgrade', '${re4Id}',
            300, 'USD', 'checkout_cancelled', 'processing'
          );

          -- 5. Historical confirmed checkout with queued admin verification.
          INSERT INTO checkouts(
            id, customer_user_id, source_cart_id, source_cart_revision,
            idempotency_key, request_fingerprint, status, total_amount_minor,
            reservation_expires_at, confirmed_at, created_at, updated_at
          ) VALUES (
            '${checkout5Id}', 'upgrade-owner', '00000000-0000-4000-8000-000000000955', 5,
            '00000000-0000-4000-8000-000000000965', 'fp-upg-5', 'confirmed', 300,
            now() + interval '15 minutes', now() - interval '6 minutes', now() - interval '20 minutes', now() - interval '6 minutes'
          );
          INSERT INTO payments(
            id, checkout_id, customer_user_id, provider, provider_scope,
            provider_payment_id, expected_amount_minor, collection_status,
            application_status, captured_amount_minor, captured_at, applied_at,
            reconciliation_requested_at, verification_status, verification_due_at
          ) VALUES (
            '${payment5Id}', '${checkout5Id}', 'upgrade-owner', 'simulated', 'sim_upgrade',
            '${pi5Id}', 300, 'captured',
            'applied', 300, now() - interval '6 minutes', now() - interval '6 minutes',
            now() - interval '5 seconds', 'queued', now() - interval '1 second'
          );
        `);
      },
      async (pool) => {
        // The current worker runs on the current schema after the upgrade.
        await applyMigrationsAfter(
          pool,
          '20261201195438_distributed_processing_hardening',
        );
        const upgradeUrl = new URL(originalEnv.DATABASE_URL!);
        upgradeUrl.pathname = '/distributed_processing_upgrade';

        process.env = {
          ...originalEnv,
          DATABASE_URL: upgradeUrl.href,
          NODE_ENV: 'test',
          PAYMENTS_PROVIDER: 'simulated',
          PAYMENTS_SIMULATED_SCOPE: 'sim_upgrade',
          PAYMENTS_SIMULATED_URL: simUrl,
          QUEUE_PREFIX: prefix,
          WORKER_CONSUMERS_ENABLED: 'true',
          OUTBOX_RELAY_INTERVAL_MS: '100',
          OUTBOX_REPAIR_INTERVAL_MS: '500',
          CHECKOUT_EXPIRATION_SWEEP_INTERVAL_MS: '150',
          PAYMENTS_RECONCILIATION_INTERVAL_MS: '150',
        };

        const worker = await Test.createTestingModule({
          imports: [WorkerModule],
        }).compile();
        await worker.init();

        try {
          const readDiagnostics = async () => {
            const [c1, inv, op2, evt3, ref3, ref4, p4] = await Promise.all([
              pool.query<{ status: string }>(
                `SELECT status FROM checkouts WHERE id = $1`,
                [checkout1Id],
              ),
              pool.query<{ reserved: number }>(
                `SELECT reserved FROM inventory_items WHERE product_id = $1`,
                ['00000000-0000-4000-8000-000000000003'],
              ),
              pool.query<{
                status: string;
                attempt_count: number;
                last_error_code: string | null;
              }>(
                `SELECT status, attempt_count, last_error_code FROM payment_gateway_operations WHERE id = $1`,
                [op2Id],
              ),
              pool.query<{
                processing_status: string;
                last_error_code: string | null;
              }>(
                `SELECT processing_status, last_error_code FROM payment_provider_events WHERE id = $1`,
                [evt3Id],
              ),
              pool.query<{ status: string }>(
                `SELECT status FROM payment_refunds WHERE payment_id = $1`,
                [payment3Id],
              ),
              pool.query<{ status: string }>(
                `SELECT status FROM payment_refunds WHERE id = $1`,
                [refund4Id],
              ),
              pool.query<{
                verification_status: string;
                verification_reason: string | null;
              }>(
                `SELECT verification_status, verification_reason FROM payments WHERE id = $1`,
                [payment5Id],
              ),
            ]);

            return {
              c1: c1.rows[0],
              inv: inv.rows[0],
              op2: op2.rows[0],
              evt3: evt3.rows[0],
              ref3: ref3.rows[0],
              ref4: ref4.rows[0],
              p4: p4.rows[0],
            };
          };

          try {
            await waitUntil(
              async () => {
                const d = await readDiagnostics();
                return (
                  d.c1?.status === 'expired' &&
                  d.inv?.reserved === 0 &&
                  d.op2?.status === 'succeeded' &&
                  d.evt3?.processing_status === 'processed' &&
                  d.ref3?.status === 'succeeded' &&
                  d.ref4?.status === 'succeeded' &&
                  d.p4?.verification_status === 'verified'
                );
              },
              10_000,
              'worker recovery across upgraded historical rows',
            );
          } catch (error) {
            const diag = await readDiagnostics();
            throw new Error(
              `${error instanceof Error ? error.message : String(error)} | state=${JSON.stringify(diag)}`,
            );
          }

          const op2Final = await pool.query<{
            attempt_count: number;
            status: string;
          }>(
            `SELECT attempt_count, status FROM payment_gateway_operations WHERE id = $1`,
            [op2Id],
          );
          expect(op2Final.rows[0]).toEqual({
            attempt_count: 3,
            status: 'succeeded',
          });

          const outboxExpired = await pool.query<{ event_type: string }>(
            `SELECT event_type FROM outbox_events WHERE aggregate_id = $1`,
            [checkout1Id],
          );
          expect(outboxExpired.rows.map((r) => r.event_type)).toContain(
            'checkout.expired.v1',
          );
        } finally {
          await worker.close();
          const client = new Redis(originalEnv.REDIS_URL!);
          try {
            const keys = await client.keys(`${prefix}:*`);
            if (keys.length > 0) await client.del(...keys);
          } finally {
            await client.quit().catch(() => client.disconnect());
          }
        }
      },
    );
  } finally {
    process.env = { ...originalEnv };
    await simServer.close();
  }
});

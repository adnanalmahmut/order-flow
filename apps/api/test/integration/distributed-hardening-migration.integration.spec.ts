import { expect, it } from 'vitest';
import {
  checkUpgrade,
  seedUpgradeProduct,
} from '../support/upgrade-database.js';

it('upgrades populated database to distributed processing hardening and enforces messaging constraints', async () => {
  const eventId = '00000000-0000-4000-8000-000000000910';
  const deliveryA = '00000000-0000-4000-8000-000000000911';
  const deliveryB = '00000000-0000-4000-8000-000000000912';
  const auditId = '00000000-0000-4000-8000-000000000913';

  await checkUpgrade(
    'distributed_processing_hardening_upgrade',
    '20261201195438_distributed_processing_hardening',
    async (pool) => {
      await seedUpgradeProduct(pool);
      await pool.query(`
        INSERT INTO checkouts(
          id, customer_user_id, source_cart_id, source_cart_revision,
          idempotency_key, request_fingerprint, total_amount_minor, reservation_expires_at
        ) VALUES (
          '00000000-0000-4000-8000-000000000901',
          'upgrade-owner',
          '00000000-0000-4000-8000-000000000902',
          1,
          '00000000-0000-4000-8000-000000000903',
          'fp-hardening-upgrade',
          1500,
          now() + interval '15 minutes'
        );
      `);
      await pool.query(
        `
        INSERT INTO outbox_events(id, event_type, aggregate_type, aggregate_id, payload)
        VALUES ($1, 'checkout.cancelled.v1', 'checkout', '00000000-0000-4000-8000-000000000901', '{"checkoutId":"00000000-0000-4000-8000-000000000901"}'::jsonb)
        `,
        [eventId],
      );
      await pool
        .query(
          `
        INSERT INTO outbox_deliveries(id, event_id, consumer, queue_name, state)
        VALUES
          ($1, $3, 'payments.checkout_lifecycle', 'commerce-events', 'pending'),
          ($2, $3, 'checkout.expiration', 'checkout-processing', 'dead_lettered')
        `,
          // Note: dead_lettered requires dead_lettered_at, so insert pending and update below
        )
        .catch(() => undefined);

      await pool.query(
        `
        INSERT INTO outbox_deliveries(id, event_id, consumer, queue_name, state)
        VALUES ($1, $2, 'payments.checkout_lifecycle', 'commerce-events', 'pending')
        `,
        [deliveryA, eventId],
      );
      await pool.query(
        `
        INSERT INTO outbox_deliveries(id, event_id, consumer, queue_name, state, dead_lettered_at)
        VALUES ($1, $2, 'checkout.expiration', 'checkout-processing', 'dead_lettered', now())
        `,
        [deliveryB, eventId],
      );
      await pool.query(
        `
        INSERT INTO inbox_messages(consumer, event_id, delivery_id)
        VALUES ('payments.checkout_lifecycle', $1, $2)
        `,
        [eventId, deliveryA],
      );
      await pool.query(
        `
        INSERT INTO outbox_dead_letter_audits(id, delivery_id, actor, reason, previous_generation, new_generation)
        VALUES ($1, $2, 'op', 'pre-upgrade audit', 1, 2)
        `,
        [auditId, deliveryB],
      );
    },
    async (pool) => {
      // 1. Inbox identity FK rejects mismatched consumer for delivery_id.
      await expect(
        pool.query(
          `
          INSERT INTO inbox_messages(consumer, event_id, delivery_id)
          VALUES ('wrong.consumer', $1, $2)
          `,
          [eventId, deliveryB],
        ),
      ).rejects.toMatchObject({ code: '23503' });

      // 2. Outbox delivery lease invariants reject invalid state/lease combinations.
      await expect(
        pool.query(
          `
          UPDATE outbox_deliveries
          SET state = 'dispatching', lease_owner = NULL, lease_until = NULL
          WHERE id = $1
          `,
          [deliveryA],
        ),
      ).rejects.toMatchObject({ code: '23514' });

      // 3. Dead-letter audits are immutable (UPDATE and DELETE rejected).
      await expect(
        pool.query(
          `UPDATE outbox_dead_letter_audits SET reason = 'tampered' WHERE id = $1`,
          [auditId],
        ),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        pool.query(`DELETE FROM outbox_dead_letter_audits WHERE id = $1`, [
          auditId,
        ]),
      ).rejects.toMatchObject({ code: '23514' });
    },
  );
});

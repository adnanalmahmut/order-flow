import { expect, it } from 'vitest';
import {
  checkUpgrade,
  seedUpgradeProduct,
} from '../support/upgrade-database.js';

it('upgrades populated database to transactional messaging and enforces outbox/inbox triggers', async () => {
  await checkUpgrade(
    'transactional_messaging_upgrade',
    '20261201182517_transactional_messaging',
    async (pool) => {
      await seedUpgradeProduct(pool);
      await pool.query(`
        INSERT INTO checkouts(
          id, customer_user_id, source_cart_id, source_cart_revision,
          idempotency_key, request_fingerprint, total_amount_minor, reservation_expires_at
        ) VALUES (
          '00000000-0000-4000-8000-000000000801',
          'upgrade-owner',
          '00000000-0000-4000-8000-000000000802',
          1,
          '00000000-0000-4000-8000-000000000803',
          'fp-msg-upgrade',
          1500,
          now() + interval '15 minutes'
        );
      `);
    },
    async (pool) => {
      const eventId = '00000000-0000-4000-8000-000000000810';
      const deliveryId = '00000000-0000-4000-8000-000000000811';

      await pool.query(
        `
        INSERT INTO outbox_events(id, event_type, aggregate_type, aggregate_id, payload)
        VALUES ($1, 'checkout.cancelled.v1', 'checkout', '00000000-0000-4000-8000-000000000801', '{"checkoutId":"00000000-0000-4000-8000-000000000801"}'::jsonb)
        `,
        [eventId],
      );

      // Outbox events are immutable.
      await expect(
        pool.query(
          `UPDATE outbox_events SET event_type = 'mutated' WHERE id = $1`,
          [eventId],
        ),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        pool.query(`DELETE FROM outbox_events WHERE id = $1`, [eventId]),
      ).rejects.toMatchObject({ code: '23514' });

      await pool.query(
        `
        INSERT INTO outbox_deliveries(id, event_id, consumer, queue_name, state)
        VALUES ($1, $2, 'payments.checkout_lifecycle', 'commerce-events', 'pending')
        `,
        [deliveryId, eventId],
      );

      // Duplicate (event_id, consumer) rejected.
      await expect(
        pool.query(
          `
          INSERT INTO outbox_deliveries(id, event_id, consumer, queue_name, state)
          VALUES ('00000000-0000-4000-8000-000000000812', $1, 'payments.checkout_lifecycle', 'commerce-events', 'pending')
          `,
          [eventId],
        ),
      ).rejects.toMatchObject({ code: '23505' });

      // Generation cannot decrease.
      await pool.query(
        `UPDATE outbox_deliveries SET generation = 2 WHERE id = $1`,
        [deliveryId],
      );
      await expect(
        pool.query(
          `UPDATE outbox_deliveries SET generation = 1 WHERE id = $1`,
          [deliveryId],
        ),
      ).rejects.toMatchObject({ code: '23514' });

      // Dead-lettered cannot transition back without incrementing generation.
      await pool.query(
        `UPDATE outbox_deliveries SET state = 'dead_lettered', dead_lettered_at = now() WHERE id = $1`,
        [deliveryId],
      );
      await expect(
        pool.query(
          `UPDATE outbox_deliveries SET state = 'pending', dead_lettered_at = null WHERE id = $1`,
          [deliveryId],
        ),
      ).rejects.toMatchObject({ code: '23514' });

      // Explicit replay increments generation.
      await pool.query(
        `UPDATE outbox_deliveries SET state = 'pending', dead_lettered_at = null, generation = 3 WHERE id = $1`,
        [deliveryId],
      );

      // Inbox message is immutable once recorded.
      await pool.query(
        `INSERT INTO inbox_messages(consumer, event_id, delivery_id) VALUES ('payments.checkout_lifecycle', $1, $2)`,
        [eventId, deliveryId],
      );
      await expect(
        pool.query(
          `DELETE FROM inbox_messages WHERE consumer = 'payments.checkout_lifecycle' AND event_id = $1`,
          [eventId],
        ),
      ).rejects.toMatchObject({ code: '23514' });

      // Completed delivery cannot transition to any other state.
      await pool.query(
        `UPDATE outbox_deliveries SET state = 'completed', completed_at = now() WHERE id = $1`,
        [deliveryId],
      );
      await expect(
        pool.query(
          `UPDATE outbox_deliveries SET state = 'pending', completed_at = null, generation = 4 WHERE id = $1`,
          [deliveryId],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    },
  );
});

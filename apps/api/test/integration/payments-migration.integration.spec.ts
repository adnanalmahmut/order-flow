import { expect, it } from 'vitest';
import {
  checkUpgrade,
  seedUpgradeProduct,
} from '../support/upgrade-database.js';

it('upgrades populated checkouts schema to payments domain and enforces FKs and triggers', async () => {
  await checkUpgrade(
    'payments_domain_upgrade',
    '20261201151237_payments_domain',
    async (pool) => {
      await seedUpgradeProduct(pool);
      await pool.query(`
        INSERT INTO checkouts(
          id, customer_user_id, source_cart_id, source_cart_revision,
          idempotency_key, request_fingerprint, total_amount_minor, reservation_expires_at
        ) VALUES (
          '00000000-0000-4000-8000-000000000701',
          'upgrade-owner',
          '00000000-0000-4000-8000-000000000702',
          1,
          '00000000-0000-4000-8000-000000000703',
          'fp-upgrade',
          1500,
          now() + interval '15 minutes'
        );
      `);
    },
    async (pool) => {
      await pool.query(`
        INSERT INTO payments(
          id, checkout_id, customer_user_id, provider, provider_scope,
          provider_payment_id, expected_amount_minor, collection_status
        ) VALUES (
          '00000000-0000-4000-8000-000000000710',
          '00000000-0000-4000-8000-000000000701',
          'upgrade-owner',
          'simulated',
          'sim_default',
          'pi_upgrade_1',
          1500,
          'awaiting_payment'
        );
      `);

      // Delete trigger blocks removal.
      await expect(
        pool.query(
          `DELETE FROM payments WHERE id = '00000000-0000-4000-8000-000000000710'`,
        ),
      ).rejects.toMatchObject({ code: '23514' });

      // Mismatched checkout amount rejected by composite FK.
      await expect(
        pool.query(`
          INSERT INTO payment_refunds(
            id, payment_id, provider, provider_scope, amount_minor, compensation_reason
          ) VALUES (
            '00000000-0000-4000-8000-000000000720',
            '00000000-0000-4000-8000-000000000710',
            'simulated',
            'sim_default',
            1000,
            'checkout_expired'
          );
        `),
      ).rejects.toMatchObject({ code: '23503' });
    },
  );
});

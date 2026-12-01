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

it('upgrades a flagged historical Stripe payment with its original identity and queued verification', async () => {
  await checkUpgrade(
    'payment_hardening_upgrade',
    '20261201164121_payments_hardening',
    async (pool) => {
      await seedUpgradeProduct(pool);
      await pool.query(`
      INSERT INTO checkouts(id, customer_user_id, source_cart_id, source_cart_revision, idempotency_key,
        request_fingerprint, total_amount_minor, reservation_expires_at)
      VALUES ('00000000-0000-4000-8000-000000000701','upgrade-owner','00000000-0000-4000-8000-000000000702',
        1,'00000000-0000-4000-8000-000000000703','upgrade',1500,now() + interval '15 minutes');
      INSERT INTO payments(id, checkout_id,customer_user_id,provider,provider_scope,provider_payment_id,
        expected_amount_minor,collection_status,review_required,review_reason_code,reconciliation_requested_at)
      VALUES ('00000000-0000-4000-8000-000000000710','00000000-0000-4000-8000-000000000701',
        'upgrade-owner','stripe_test','stripe_test:default','pi_historical',1500,'awaiting_payment',true,'legacy_review',now());
      INSERT INTO payment_provider_events(id,provider,provider_scope,provider_event_id,event_type,
        provider_object_type,provider_object_id)
      VALUES ('00000000-0000-4000-8000-000000000720','stripe_test','stripe_test:default','evt_historical',
        'charge.dispute.created','payment_intent','pi_historical');
    `);
    },
    async (pool) => {
      expect(
        (await pool.query('SELECT * FROM payments')).rows[0],
      ).toMatchObject({
        provider_scope: 'stripe_test:default',
        provider_payment_id: 'pi_historical',
        expected_amount_minor: '1500',
        review_required: true,
        review_reason_code: 'legacy_review',
        verification_status: 'queued',
        verification_due_at: expect.any(Date),
      });
      expect(
        (await pool.query('SELECT * FROM payment_provider_events')).rows[0],
      ).toMatchObject({
        processing_status: 'received',
        event_type: 'charge.dispute.created',
        event_fence_token: 0,
      });
    },
  );
});

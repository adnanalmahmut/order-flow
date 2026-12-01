import { it, expect } from 'vitest';
import {
  checkUpgrade,
  seedUpgradeProduct,
} from '../support/upgrade-database.js';

it('upgrades from populated core-commerce schema with empty order tables and active constraints', async () => {
  await checkUpgrade(
    'orders_upgrade',
    '20261201123312_blue_masque',
    async (pool) => {
      await seedUpgradeProduct(pool);
      await pool.query(
        `INSERT INTO inventory_items(product_id,organization_id,store_id,on_hand) SELECT id,organization_id,store_id,4 FROM products`,
      );
    },
    async (pool) => {
      expect((await pool.query('SELECT id FROM checkouts')).rows).toEqual([]);
      expect((await pool.query('SELECT id FROM store_orders')).rows).toEqual(
        [],
      );
      expect((await pool.query('SELECT id FROM order_items')).rows).toEqual([]);
      expect(
        (await pool.query('SELECT price_minor FROM products')).rows,
      ).toEqual([{ price_minor: 150 }]);

      await expect(
        pool.query(`
          INSERT INTO checkouts(
            id, customer_user_id, source_cart_id, source_cart_revision,
            idempotency_key, request_fingerprint, total_amount_minor, reservation_expires_at
          ) VALUES (
            '00000000-0000-4000-8000-000000000010',
            'upgrade-owner',
            '00000000-0000-4000-8000-000000000011',
            1,
            '00000000-0000-4000-8000-000000000012',
            'fp',
            100,
            now() + interval '15 minutes'
          );
          INSERT INTO store_orders(
            id, checkout_id, organization_id, store_id,
            store_name_snapshot, store_slug_snapshot, subtotal_minor
          ) VALUES (
            '00000000-0000-4000-8000-000000000013',
            '00000000-0000-4000-8000-000000000010',
            'wrong-org',
            '00000000-0000-4000-8000-000000000001',
            'Market',
            'market',
            100
          );
        `),
      ).rejects.toMatchObject({ code: '23503' });
    },
  );
});

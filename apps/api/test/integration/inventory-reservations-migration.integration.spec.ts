import { it, expect } from 'vitest';
import {
  checkUpgrade,
  seedUpgradeProduct,
} from '../support/upgrade-database.js';

it('upgrades populated inventory and orders schema and enforces composite reservation foreign keys', async () => {
  await checkUpgrade(
    'inventory_reservations_upgrade',
    '20261201130434_modern_the_spike',
    async (pool) => {
      await seedUpgradeProduct(pool);
      await pool.query(
        `INSERT INTO inventory_items(product_id,organization_id,store_id,on_hand) SELECT id,organization_id,store_id,5 FROM products`,
      );
      await pool.query(`
        INSERT INTO checkouts(
          id, customer_user_id, source_cart_id, source_cart_revision,
          idempotency_key, request_fingerprint, total_amount_minor, reservation_expires_at
        ) VALUES (
          '00000000-0000-4000-8000-000000000020',
          'upgrade-owner',
          '00000000-0000-4000-8000-000000000021',
          1,
          '00000000-0000-4000-8000-000000000022',
          'fp',
          300,
          now() + interval '15 minutes'
        );
        INSERT INTO store_orders(
          id, checkout_id, organization_id, store_id,
          store_name_snapshot, store_slug_snapshot, subtotal_minor
        ) VALUES (
          '00000000-0000-4000-8000-000000000023',
          '00000000-0000-4000-8000-000000000020',
          'upgrade-org',
          '00000000-0000-4000-8000-000000000001',
          'Market',
          'market',
          300
        );
        INSERT INTO order_items(
          id, store_order_id, checkout_id, organization_id, store_id, product_id,
          product_name_snapshot, sku_snapshot, unit_price_minor, quantity, line_total_minor
        ) VALUES (
          '00000000-0000-4000-8000-000000000024',
          '00000000-0000-4000-8000-000000000023',
          '00000000-0000-4000-8000-000000000020',
          'upgrade-org',
          '00000000-0000-4000-8000-000000000001',
          '00000000-0000-4000-8000-000000000003',
          'Apple',
          'A',
          150,
          2,
          300
        );
      `);
    },
    async (pool) => {
      expect(
        (await pool.query('SELECT on_hand, reserved FROM inventory_items'))
          .rows,
      ).toEqual([{ on_hand: 5, reserved: 0 }]);
      expect(
        (await pool.query('SELECT id FROM inventory_reservations')).rows,
      ).toEqual([]);

      // Mismatched reserved_quantity against order_items.quantity is rejected by composite FK.
      await expect(
        pool.query(`
          INSERT INTO inventory_reservations(
            id, order_item_id, checkout_id, product_id, organization_id, store_id, reserved_quantity
          ) VALUES (
            '00000000-0000-4000-8000-000000000025',
            '00000000-0000-4000-8000-000000000024',
            '00000000-0000-4000-8000-000000000020',
            '00000000-0000-4000-8000-000000000003',
            'upgrade-org',
            '00000000-0000-4000-8000-000000000001',
            1
          );
        `),
      ).rejects.toMatchObject({ code: '23503' });
    },
  );
});

import { describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import {
  checkUpgrade,
  seedUpgradeProduct,
} from '../support/upgrade-database.js';

const TARGET_MIGRATION = '20261201142833_reservation_ledger_fk_integrity';

async function seedTwoCheckoutsAndReservation(pool: Pool) {
  await seedUpgradeProduct(pool);
  await pool.query(
    `INSERT INTO inventory_items(product_id,organization_id,store_id,on_hand,reserved,version)
     SELECT id,organization_id,store_id,10,2,2 FROM products`,
  );
  await pool.query(`
    INSERT INTO checkouts(
      id, customer_user_id, source_cart_id, source_cart_revision,
      idempotency_key, request_fingerprint, total_amount_minor, reservation_expires_at
    ) VALUES
      ('00000000-0000-4000-8000-000000000101', 'upgrade-owner', '00000000-0000-4000-8000-000000000111', 1, '00000000-0000-4000-8000-000000000121', 'fp-1', 300, now() + interval '15 minutes'),
      ('00000000-0000-4000-8000-000000000102', 'upgrade-owner', '00000000-0000-4000-8000-000000000112', 2, '00000000-0000-4000-8000-000000000122', 'fp-2', 300, now() + interval '15 minutes');
    INSERT INTO store_orders(
      id, checkout_id, organization_id, store_id,
      store_name_snapshot, store_slug_snapshot, subtotal_minor
    ) VALUES
      ('00000000-0000-4000-8000-000000000201', '00000000-0000-4000-8000-000000000101', 'upgrade-org', '00000000-0000-4000-8000-000000000001', 'Market', 'market', 300),
      ('00000000-0000-4000-8000-000000000202', '00000000-0000-4000-8000-000000000102', 'upgrade-org', '00000000-0000-4000-8000-000000000001', 'Market', 'market', 300);
    INSERT INTO order_items(
      id, store_order_id, checkout_id, organization_id, store_id, product_id,
      product_name_snapshot, sku_snapshot, unit_price_minor, quantity, line_total_minor
    ) VALUES (
      '00000000-0000-4000-8000-000000000301',
      '00000000-0000-4000-8000-000000000201',
      '00000000-0000-4000-8000-000000000101',
      'upgrade-org',
      '00000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000003',
      'Apple', 'A', 150, 2, 300
    );
    INSERT INTO inventory_reservations(
      id, order_item_id, checkout_id, product_id, organization_id, store_id, reserved_quantity
    ) VALUES (
      '00000000-0000-4000-8000-000000000401',
      '00000000-0000-4000-8000-000000000301',
      '00000000-0000-4000-8000-000000000101',
      '00000000-0000-4000-8000-000000000003',
      'upgrade-org',
      '00000000-0000-4000-8000-000000000001',
      2
    );
  `);
}

describe('Reservation ledger 6-column FK migration integrity', () => {
  it('upgrades valid existing ledger rows cleanly and enforces the 6-column FK afterward', async () => {
    await checkUpgrade(
      'ledger_fk_valid_upgrade',
      TARGET_MIGRATION,
      async (pool) => {
        await seedTwoCheckoutsAndReservation(pool);
        await pool.query(`
          INSERT INTO inventory_reservation_events(
            id, reservation_id, checkout_id, product_id, organization_id, store_id,
            event_type, quantity, before_on_hand, after_on_hand, before_reserved, after_reserved, inventory_version
          ) VALUES (
            '00000000-0000-4000-8000-000000000501',
            '00000000-0000-4000-8000-000000000401',
            '00000000-0000-4000-8000-000000000101',
            '00000000-0000-4000-8000-000000000003',
            'upgrade-org',
            '00000000-0000-4000-8000-000000000001',
            'reserved', 2, 10, 10, 0, 2, 2
          );
        `);
      },
      async (pool) => {
        await expect(
          pool.query(`
            INSERT INTO inventory_reservation_events(
              id, reservation_id, checkout_id, product_id, organization_id, store_id,
              event_type, quantity, before_on_hand, after_on_hand, before_reserved, after_reserved, inventory_version
            ) VALUES (
              '00000000-0000-4000-8000-000000000502',
              '00000000-0000-4000-8000-000000000401',
              '00000000-0000-4000-8000-000000000102',
              '00000000-0000-4000-8000-000000000003',
              'upgrade-org',
              '00000000-0000-4000-8000-000000000001',
              'released', 2, 10, 10, 2, 0, 3
            );
          `),
        ).rejects.toMatchObject({ code: '23503' });

        await expect(
          pool.query(`
            INSERT INTO inventory_reservation_events(
              id, reservation_id, checkout_id, product_id, organization_id, store_id,
              event_type, quantity, before_on_hand, after_on_hand, before_reserved, after_reserved, inventory_version
            ) VALUES (
              '00000000-0000-4000-8000-000000000503',
              '00000000-0000-4000-8000-000000000401',
              '00000000-0000-4000-8000-000000000101',
              '00000000-0000-4000-8000-000000000003',
              'upgrade-org',
              '00000000-0000-4000-8000-000000000001',
              'released', 5, 10, 10, 5, 0, 3
            );
          `),
        ).rejects.toMatchObject({ code: '23503' });
      },
    );
  });

  it('fails loudly without modifying data when historical rows mismatch checkout_id or quantity', async () => {
    await expect(
      checkUpgrade(
        'ledger_fk_corrupt_upgrade',
        TARGET_MIGRATION,
        async (pool) => {
          await seedTwoCheckoutsAndReservation(pool);
          // Permitted under the pre-hardening 4-column FK: cross-checkout + wrong quantity.
          await pool.query(`
            INSERT INTO inventory_reservation_events(
              id, reservation_id, checkout_id, product_id, organization_id, store_id,
              event_type, quantity, before_on_hand, after_on_hand, before_reserved, after_reserved, inventory_version
            ) VALUES (
              '00000000-0000-4000-8000-000000000599',
              '00000000-0000-4000-8000-000000000401',
              '00000000-0000-4000-8000-000000000102',
              '00000000-0000-4000-8000-000000000003',
              'upgrade-org',
              '00000000-0000-4000-8000-000000000001',
              'reserved', 5, 10, 10, 0, 5, 2
            );
          `);
        },
        async () => {
          throw new Error('Upgrade must not succeed with corrupt ledger rows');
        },
      ),
    ).rejects.toThrow(/Cannot enforce 6-column reservation ledger FK/);

    const url = new URL(process.env.DATABASE_URL!);
    url.pathname = '/ledger_fk_corrupt_upgrade';
    const inspectPool = new Pool({ connectionString: url.href });
    try {
      const res = await inspectPool.query<{
        checkout_id: string;
        quantity: number;
      }>(
        `SELECT checkout_id, quantity FROM inventory_reservation_events WHERE id = '00000000-0000-4000-8000-000000000599'`,
      );
      expect(res.rows[0]).toEqual({
        checkout_id: '00000000-0000-4000-8000-000000000102',
        quantity: 5,
      });
    } finally {
      await inspectPool.end();
    }
  });
});

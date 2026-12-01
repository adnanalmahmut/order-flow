import { it, expect } from 'vitest';
import {
  checkUpgrade,
  seedUpgradeProduct,
} from '../support/upgrade-database.js';

it('upgrades empty and populated carts with safe cart revisions', async () => {
  await checkUpgrade(
    'checkout_upgrade',
    '20261201132158_nifty_risque',
    async (pool) => {
      await seedUpgradeProduct(pool);
      await pool.query(`
        INSERT INTO auth."user"(id, name, email) VALUES ('empty-cart-user', 'Empty', 'empty@upgrade.test');
        INSERT INTO carts(id, user_id) VALUES ('00000000-0000-4000-8000-000000000030', 'upgrade-owner');
        INSERT INTO carts(id, user_id) VALUES ('00000000-0000-4000-8000-000000000031', 'empty-cart-user');
        INSERT INTO cart_items(id, cart_id, product_id, quantity, slot)
        VALUES ('00000000-0000-4000-8000-000000000032', '00000000-0000-4000-8000-000000000030', '00000000-0000-4000-8000-000000000003', 2, 1);
      `);
    },
    async (pool) => {
      const rows = (
        await pool.query(
          'SELECT user_id, revision FROM carts ORDER BY user_id ASC',
        )
      ).rows;
      expect(rows).toEqual([
        { user_id: 'empty-cart-user', revision: 0 },
        { user_id: 'upgrade-owner', revision: 1 },
      ]);
    },
  );
});

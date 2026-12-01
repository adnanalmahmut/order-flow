import { it, expect } from 'vitest';
import {
  checkUpgrade,
  seedUpgradeProduct,
} from '../support/upgrade-database.js';
it('upgrades existing stock without changing products or creating customer carts', async () => {
  await checkUpgrade(
    'cart_upgrade',
    '20261201112649_omniscient_senator_kelly',
    async (pool) => {
      await seedUpgradeProduct(pool);
      await pool.query(
        `INSERT INTO inventory_items(product_id,organization_id,store_id,on_hand) SELECT id,organization_id,store_id,3 FROM products`,
      );
    },
    async (pool) => {
      expect(
        (await pool.query('SELECT on_hand,reserved FROM inventory_items')).rows,
      ).toEqual([{ on_hand: 3, reserved: 0 }]);
      expect((await pool.query('SELECT id FROM carts')).rows).toEqual([]);
      expect((await pool.query('SELECT id FROM cart_items')).rows).toEqual([]);
    },
  );
});

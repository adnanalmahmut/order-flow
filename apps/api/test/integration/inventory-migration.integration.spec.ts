import { it, expect } from 'vitest';
import {
  checkUpgrade,
  seedUpgradeProduct,
} from '../support/upgrade-database.js';
it('preserves existing catalog products with zero implicit inventory on upgrade', async () => {
  await checkUpgrade(
    'inventory_upgrade',
    '20261201111547_tricky_arclight',
    seedUpgradeProduct,
    async (pool) => {
      expect(
        (await pool.query('SELECT price_minor FROM products')).rows,
      ).toEqual([{ price_minor: 150 }]);
      expect(
        (await pool.query('SELECT product_id FROM inventory_items')).rows,
      ).toEqual([]);
      await expect(
        pool.query(
          `INSERT INTO inventory_items(product_id,store_id,organization_id) VALUES ('00000000-0000-4000-8000-000000000003','00000000-0000-4000-8000-000000000001','unrelated-org')`,
        ),
      ).rejects.toMatchObject({ code: '23503' });
    },
  );
});

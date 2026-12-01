import { expect, it } from 'vitest';
import { checkUpgrade } from '../support/upgrade-database.js';
it('upgrades a provisioned store and enforces its composite product reference', async () => {
  await checkUpgrade(
    'catalog_upgrade',
    '20261201110407_freezing_kang',
    async (pool) => {
      await pool.query(`INSERT INTO auth."user"(id,name,email) VALUES ('owner','Owner','owner@example.test');
 INSERT INTO auth.organization(id,name,slug,created_at) VALUES ('merchant','Merchant','merchant',now());
 INSERT INTO auth.member(id,user_id,organization_id,role,created_at) VALUES ('m','owner','merchant','owner',now());
 INSERT INTO stores(id,owner_user_id,organization_id,name,slug,description) VALUES ('00000000-0000-4000-8000-000000000001','owner','merchant','Store','store','Store description');`);
    },
    async (pool) => {
      const result = await pool.query('SELECT owner_user_id FROM stores');
      expect(result.rows).toEqual([{ owner_user_id: 'owner' }]);
      expect(
        (
          await pool.query(
            "SELECT convalidated FROM pg_constraint WHERE conname='product_store_organization_fk'",
          )
        ).rows,
      ).toEqual([{ convalidated: true }]);
    },
  );
});

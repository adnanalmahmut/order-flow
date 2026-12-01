import { expect, it } from 'vitest';
import { checkUpgrade } from '../support/upgrade-database.js';

it('indexes existing applications and preserves previously issued long slugs', async () => {
  const slug = 'a'.repeat(100) + '-00000000-0000-4000-8000-000000000001';
  await checkUpgrade(
    'onboarding_hardening',
    '20261201114415_cooing_revanche',
    async (pool) => {
      await pool.query(`INSERT INTO auth."user"(id,name,email) VALUES ('legacy-owner','Owner','owner@legacy.test'),('legacy-admin','Reviewer','admin@legacy.test');
      INSERT INTO auth.organization(id,name,slug,created_at) VALUES ('legacy-org','Market','legacy-market',now());
      INSERT INTO auth.member(id,user_id,organization_id,role,created_at) VALUES ('legacy-membership','legacy-owner','legacy-org','owner',now())`);
      await pool.query(
        `INSERT INTO stores(id,owner_user_id,organization_id,name,slug,description)
      VALUES ('00000000-0000-4000-8000-000000000001','legacy-owner','legacy-org','Market',$1,'Legacy market')`,
        [slug],
      );
      await pool.query(`INSERT INTO merchant_applications(id,applicant_user_id,proposed_store_name,business_description,contact_phone,country_code,status,approved_store_id,reviewer_user_id,reviewed_at)
      SELECT gen_random_uuid(),owner_user_id,name,description,'+12025550100','US','approved',id,'legacy-admin',now() FROM stores`);
    },
    async (pool) => {
      expect(
        (
          await pool.query(
            'SELECT slug,merchant_applications.status FROM stores JOIN merchant_applications ON approved_store_id=stores.id',
          )
        ).rows,
      ).toEqual([{ slug, status: 'approved' }]);
      const indexes = await pool.query(
        "SELECT indexname FROM pg_indexes WHERE tablename='merchant_applications' AND indexname LIKE '%_page' ORDER BY indexname",
      );
      expect(indexes.rows.map((row) => row.indexname)).toEqual([
        'application_applicant_page',
        'application_created_page',
        'application_status_page',
      ]);
    },
  );
});

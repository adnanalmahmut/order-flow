import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import { expect, it } from 'vitest';

// Testcontainers owns this cluster and removes the upgrade database at teardown.
it('upgrades the populated foundation schema without rewriting existing memberships', async () => {
  const url = new URL(process.env.DATABASE_URL!);
  const cluster = new Pool({ connectionString: url.href });
  try {
    await cluster.query('CREATE DATABASE merchant_migration_test');
  } finally {
    await cluster.end();
  }
  url.pathname = '/merchant_migration_test';
  const pool = new Pool({ connectionString: url.href });
  try {
    await pool.query(
      await readFile(
        'drizzle/20261130220844_happy_shiver_man/migration.sql',
        'utf8',
      ),
    );
    await pool.query(`INSERT INTO auth."user" (id,name,email) VALUES ('legacy-user','Legacy','legacy@example.test');
      INSERT INTO auth.organization (id,name,slug,created_at) VALUES ('legacy','Legacy','legacy',now());
      INSERT INTO auth.member (id,organization_id,user_id,role,created_at) VALUES ('legacy-member','legacy','legacy-user','owner',now());`);
    await pool.query(
      await readFile(
        'drizzle/20261201103833_salty_starfox/migration.sql',
        'utf8',
      ),
    );
    expect((await pool.query('SELECT role FROM auth.member')).rows).toEqual([
      { role: 'owner' },
    ]);
    expect((await pool.query('SELECT id FROM stores')).rows).toEqual([]);
  } finally {
    await pool.end();
  }
});

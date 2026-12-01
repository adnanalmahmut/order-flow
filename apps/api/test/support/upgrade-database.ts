import { readFile, readdir } from 'node:fs/promises';
import { Pool } from 'pg';

// Each test database lives in the ephemeral PostgreSQL Testcontainer.
export async function checkUpgrade(
  databaseName: string,
  target: string,
  before: (pool: Pool) => Promise<void>,
  after: (pool: Pool) => Promise<void>,
) {
  if (!/^[a-z_]+$/.test(databaseName))
    throw new Error('Invalid test database name');
  const url = new URL(process.env.DATABASE_URL!);
  const cluster = new Pool({ connectionString: url.href });
  try {
    await cluster.query('CREATE DATABASE ' + databaseName);
  } finally {
    await cluster.end();
  }
  url.pathname = '/' + databaseName;
  const pool = new Pool({ connectionString: url.href });
  try {
    const migrations = (await readdir('drizzle', { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    if (!migrations.includes(target))
      throw new Error('Missing target migration');
    for (const migration of migrations) {
      if (migration === target) await before(pool);
      await pool.query(
        await readFile('drizzle/' + migration + '/migration.sql', 'utf8'),
      );
      if (migration === target) break;
    }
    await after(pool);
  } finally {
    await pool.end();
  }
}

/**
 * Applies every migration after `target`, so tests that boot the current
 * application after an upgrade run against the current schema.
 */
export async function applyMigrationsAfter(pool: Pool, target: string) {
  const migrations = (await readdir('drizzle', { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  for (const migration of migrations.filter((name) => name > target)) {
    await pool.query(
      await readFile('drizzle/' + migration + '/migration.sql', 'utf8'),
    );
  }
}

export async function seedUpgradeProduct(pool: Pool) {
  await pool.query(`
 INSERT INTO auth."user"(id,name,email) VALUES ('upgrade-owner','Owner','owner@upgrade.test');
 INSERT INTO auth.organization(id,name,slug,created_at) VALUES ('upgrade-org','Market','market',now());
 INSERT INTO auth.member(id,user_id,organization_id,role,created_at) VALUES ('upgrade-member','upgrade-owner','upgrade-org','owner',now());
 INSERT INTO stores(id,owner_user_id,organization_id,name,slug,description)
 VALUES ('00000000-0000-4000-8000-000000000001','upgrade-owner','upgrade-org','Market','market','Local market');
 INSERT INTO categories(id,name) VALUES ('00000000-0000-4000-8000-000000000002','Fruit');
 INSERT INTO products(id,store_id,organization_id,category_id,sku,name,slug,description,price_minor)
 VALUES ('00000000-0000-4000-8000-000000000003','00000000-0000-4000-8000-000000000001','upgrade-org','00000000-0000-4000-8000-000000000002','A','Apple','apple','Apple',150);`);
}

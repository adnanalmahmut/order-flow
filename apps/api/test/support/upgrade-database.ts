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

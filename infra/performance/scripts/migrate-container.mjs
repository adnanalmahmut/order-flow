import { resolve } from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';

const { Pool } = pg;

const databaseUrl = process.env.DATABASE_URL;
const expectedDb = process.env.PERF_POSTGRES_DB ?? 'order_flow_perf';

if (!databaseUrl) {
  throw new Error('DATABASE_URL is required for perf-migrate');
}

const parsed = new URL(databaseUrl);
const dbName = parsed.pathname.replace(/^\//, '');
if (dbName !== expectedDb || !/^order_flow_perf(?:_[a-z0-9_]+)?$/.test(dbName)) {
  throw new Error(
    `Refusing to migrate non-performance database "${dbName}" (expected "${expectedDb}")`,
  );
}

const pool = new Pool({ connectionString: databaseUrl });
try {
  await migrate(drizzle({ client: pool }), {
    migrationsFolder: resolve('/workspace/apps/api/drizzle'),
  });
  await pool.query('CREATE EXTENSION IF NOT EXISTS pg_stat_statements;');
  await pool.query(
    `COMMENT ON DATABASE "${dbName.replace(/"/g, '""')}" IS 'orderflow:perf:isolated:v1';`,
  );
  console.log(`perf-migrate completed for database ${dbName}`);
} finally {
  await pool.end();
}

import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { loadSecretFile } from './secret-files.mjs';

loadSecretFile(process.env, 'MIGRATION_DATABASE_URL');
const connectionString = process.env.MIGRATION_DATABASE_URL;
const target = connectionString && URL.parse(connectionString);
if (
  !target?.hostname ||
  !['postgres:', 'postgresql:'].includes(target.protocol) ||
  target.pathname.length < 2
) {
  throw new Error('MIGRATION_DATABASE_URL must identify a PostgreSQL database');
}

const client = new pg.Client({
  connectionString,
  connectionTimeoutMillis: 5_000,
  statement_timeout: 120_000,
  query_timeout: 125_000,
  application_name: 'orderflow-migration',
});

try {
  await client.connect();
  // Keep the advisory lock across the journal read and all migration transactions.
  const {
    rows: [lock],
  } = await client.query(
    'SELECT pg_try_advisory_lock(263741245, 944697) AS locked',
  );
  if (!lock.locked) {
    console.error('Another OrderFlow migrator holds the database lock');
    process.exitCode = 1;
  } else {
    await migrate(drizzle({ client }), {
      migrationsFolder: fileURLToPath(new URL('./drizzle', import.meta.url)),
    });
    console.log('OrderFlow migrations complete');
  }
} catch (error) {
  const code =
    typeof error?.code === 'string' && /^[A-Z0-9]{5}$/.test(error.code)
      ? error.code
      : 'unknown';
  console.error(`OrderFlow migration failed (SQLSTATE ${code})`);
  process.exitCode = 1;
} finally {
  await client.end();
}

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { loadSecretFile } from './secret-files.mjs';

const mode = process.argv[2] ?? 'apply';
if (!['apply', 'status'].includes(mode)) {
  throw new Error('Expected apply or status');
}
const migrationsFolder = fileURLToPath(new URL('./drizzle', import.meta.url));
const journal = JSON.parse(
  readFileSync(`${migrationsFolder}/meta/_journal.json`, 'utf8'),
);
const available = journal.entries.map((entry) => Number(entry.when));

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
    if (mode === 'apply') {
      await migrate(drizzle({ client }), { migrationsFolder });
    }
    const state = await migrationState(client);
    // One line of counts only: deployment automation parses this output.
    console.log(`orderflow-migrations ${JSON.stringify(state)}`);
    if (state.unknown > 0) {
      console.error('The database has migrations this release does not know');
      process.exitCode = 1;
    } else if (mode === 'apply' && state.pending > 0) {
      console.error('Migrations remain pending after apply');
      process.exitCode = 1;
    }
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

async function migrationState(client) {
  const {
    rows: [{ exists }],
  } = await client.query(
    "SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS exists",
  );
  const applied = exists
    ? (
        await client.query(
          'SELECT created_at FROM drizzle.__drizzle_migrations ORDER BY created_at',
        )
      ).rows.map((row) => Number(row.created_at))
    : [];
  const latest = applied.length ? Math.max(...applied) : -Infinity;
  const known = new Set(available);
  return {
    applied: applied.length,
    available: available.length,
    // Drizzle applies every journal entry newer than the latest applied one.
    pending: available.filter((when) => when > latest).length,
    unknown: applied.filter((when) => !known.has(when)).length,
  };
}

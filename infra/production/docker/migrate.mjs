import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import {
  MIGRATION_NAME,
  classify,
  parsePolicy,
  policyProblems,
} from './migration-policy.mjs';
import { loadSecretFile } from './secret-files.mjs';

// apply [--allow-breaking]  migrate; breaking migrations only when explicitly allowed
// status                    report state; fail when the database is ahead of this release
// inspect                   report state, including migrations unknown to this release
// classify NAME...          print this release's policy for the named migrations
const [mode = 'apply', ...args] = process.argv.slice(2);
const usage = 'Expected apply [--allow-breaking], status, inspect or classify NAME...';
if (
  !['apply', 'status', 'inspect', 'classify'].includes(mode) ||
  (mode === 'apply' && !(args.length === 0 || args.join() === '--allow-breaking')) ||
  (['status', 'inspect'].includes(mode) && args.length > 0) ||
  (mode === 'classify' && !args.every((name) => MIGRATION_NAME.test(name)))
) {
  throw new Error(usage);
}

const migrationsFolder = fileURLToPath(new URL('./drizzle', import.meta.url));
// The same reader drizzle's migrate() uses, so status and apply agree.
const available = readMigrationFiles({ migrationsFolder }).map(
  (migration) => migration.name,
);
const policy = parsePolicy(
  readFileSync(new URL('./migration-compatibility.json', import.meta.url), 'utf8'),
);

if (mode === 'classify') {
  // Deployment automation parses this line; it never needs the database.
  console.log(
    `orderflow-migration-policy ${args.map((name) => `${name}=${classify(policy, name)}`).join(' ')}`,
  );
  process.exit(0);
}

const problems = policyProblems(policy, available);
if (problems.length > 0) {
  console.error(`Invalid migration policy: ${problems.join('; ')}`);
  process.exit(1);
}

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

function report(state) {
  // Counts on one line and unknown names on another: deployment automation
  // parses both. Names are validated migration identifiers only.
  const { unknownNames, ...counts } = state;
  console.log(`orderflow-migrations ${JSON.stringify(counts)}`);
  console.log(`orderflow-migrations-unknown ${unknownNames.join(' ')}`.trimEnd());
}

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
    const before = await migrationState(client);
    if (mode === 'inspect') {
      report(before);
    } else if (before.unknown > 0) {
      report(before);
      console.error('The database has migrations this release does not know');
      process.exitCode = 1;
    } else if (mode === 'status') {
      report(before);
    } else if (before.unclassified > 0) {
      report(before);
      console.error('Pending migrations lack a compatibility classification');
      process.exitCode = 1;
    } else if (before.breaking > 0 && args[0] !== '--allow-breaking') {
      report(before);
      console.error('Pending breaking migrations require the maintenance strategy');
      process.exitCode = 1;
    } else {
      await migrate(drizzle({ client }), { migrationsFolder });
      const after = await migrationState(client);
      report(after);
      if (after.pending > 0) {
        console.error('Migrations remain pending after apply');
        process.exitCode = 1;
      }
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
    rows: [{ journal, tables }],
  } = await client.query(`
    SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS journal,
      (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname IN ('public', 'auth') AND c.relkind IN ('r', 'p')) AS tables`);
  const applied = journal
    ? (
        await client.query('SELECT name FROM drizzle.__drizzle_migrations')
      ).rows.map((row) => row.name)
    : [];
  // Drizzle runs every local migration whose name is not recorded.
  const recorded = new Set(applied);
  const known = new Set(available);
  const pending = available.filter((name) => !recorded.has(name));
  const unknownNames = applied.filter((name) => !known.has(name));
  return {
    applied: applied.length,
    available: available.length,
    pending: pending.length,
    unknown: unknownNames.length,
    breaking: pending.filter((name) => classify(policy, name) === 'breaking').length,
    unclassified: pending.filter((name) => classify(policy, name) === 'unclassified')
      .length,
    // Application tables, used to tell a genuinely empty database from one
    // whose migration history is missing.
    tables,
    unknownNames: unknownNames.map((name) =>
      typeof name === 'string' && MIGRATION_NAME.test(name) ? name : 'invalid',
    ),
  };
}

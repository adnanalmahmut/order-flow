// Rolling-compatibility classification for database migrations.
//
// "compatible": the previous release keeps working on the migrated schema
// (expand: new tables, nullable or defaulted columns, new indexes).
// "breaking": the previous release may fail on it (contract: drops, renames,
// type or constraint changes). Breaking migrations need maintenance mode, and
// no release that predates one may be restarted against it.
// Migrations up to `baseline` shipped before the first production release and
// are part of every deployable release.

export const MIGRATION_NAME = /^[0-9]{14}_[a-z0-9_]+$/;
const CLASSES = new Set(['compatible', 'breaking']);

export function parsePolicy(text) {
  const policy = JSON.parse(text);
  const keys = Object.keys(policy ?? {}).sort();
  if (keys.join() !== 'baseline,migrations') {
    throw new Error('Migration policy must contain exactly baseline and migrations');
  }
  if (!MIGRATION_NAME.test(policy.baseline)) {
    throw new Error('Migration policy baseline must be a migration name');
  }
  if (typeof policy.migrations !== 'object' || Array.isArray(policy.migrations)) {
    throw new Error('Migration policy migrations must be an object');
  }
  for (const [name, value] of Object.entries(policy.migrations)) {
    if (!MIGRATION_NAME.test(name) || name <= policy.baseline) {
      throw new Error(`Invalid migration policy entry ${name}`);
    }
    if (!CLASSES.has(value)) {
      throw new Error(`Migration ${name} must be compatible or breaking`);
    }
  }
  return policy;
}

/** Returns compatible, breaking, baseline or unclassified for one migration. */
export function classify(policy, name) {
  if (Object.hasOwn(policy.migrations, name)) return policy.migrations[name];
  if (MIGRATION_NAME.test(name) && name <= policy.baseline) return 'baseline';
  return 'unclassified';
}

/** Problems that make a release's migration set undeployable. */
export function policyProblems(policy, available) {
  const problems = [];
  const known = new Set(available);
  if (!known.has(policy.baseline)) {
    problems.push(`baseline ${policy.baseline} is not a migration`);
  }
  for (const name of available) {
    if (classify(policy, name) === 'unclassified') {
      problems.push(`${name} has no compatibility classification`);
    }
  }
  for (const name of Object.keys(policy.migrations)) {
    if (!known.has(name)) problems.push(`${name} is classified but missing`);
  }
  return problems;
}

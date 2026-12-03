// Checks a requested image pair against the release manifest of a successful
// release workflow run in this repository. This establishes which digests the
// trusted workflow published; it is not a cryptographic build attestation.
//
// Usage: node verify-release.mjs RUN_JSON MANIFEST_JSON REPOSITORY APPLICATION MIGRATOR
//   RUN_JSON is the REST representation of the workflow run.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const DIGEST = '@sha256:[a-f0-9]{64}';
const MANIFEST_KEYS = [
  'application',
  'attested',
  'migrator',
  'revision',
  'run_attempt',
  'run_id',
  'version',
];

export function verifyRelease({ run, manifest, repository, application, migrator }) {
  const problems = [];
  const owner = repository.split('/')[0].toLowerCase();
  const expect = (ok, message) => ok || problems.push(message);

  expect(run?.path === '.github/workflows/release.yml', 'run is not the release workflow');
  expect(run?.repository?.full_name === repository, 'run belongs to another repository');
  expect(run?.head_repository?.full_name === repository, 'run was built from a fork');
  expect(['push', 'workflow_dispatch'].includes(run?.event), 'run event is not trusted');
  expect(
    run?.status === 'completed' && run?.conclusion === 'success',
    'release run did not succeed',
  );
  expect(/^[a-f0-9]{40}$/.test(run?.head_sha ?? ''), 'run has no commit');

  expect(
    JSON.stringify(Object.keys(manifest ?? {}).sort()) === JSON.stringify(MANIFEST_KEYS),
    'manifest has unexpected fields',
  );
  expect(String(manifest?.run_id) === String(run?.id), 'manifest is from another run');
  expect(
    String(manifest?.run_attempt) === String(run?.run_attempt),
    'manifest is from another run attempt',
  );
  expect(manifest?.revision === run?.head_sha, 'manifest revision differs from the run');
  expect(
    new RegExp(`^ghcr\\.io/${owner}/orderflow-application${DIGEST}$`).test(
      manifest?.application ?? '',
    ),
    'manifest application is not an approved repository digest',
  );
  expect(
    new RegExp(`^ghcr\\.io/${owner}/orderflow-migrator${DIGEST}$`).test(
      manifest?.migrator ?? '',
    ),
    'manifest migrator is not an approved repository digest',
  );
  expect(manifest?.application === application, 'application digest is not in this release');
  expect(manifest?.migrator === migrator, 'migrator digest is not in this release');
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [runPath, manifestPath, repository, application, migrator] = process.argv.slice(2);
  const problems = verifyRelease({
    run: JSON.parse(readFileSync(runPath, 'utf8')),
    manifest: JSON.parse(readFileSync(manifestPath, 'utf8')),
    repository,
    application,
    migrator,
  });
  if (problems.length > 0) {
    console.error(`Release verification failed: ${problems.join('; ')}`);
    process.exit(1);
  }
  console.log(`Release ${repository} run ${JSON.parse(readFileSync(runPath, 'utf8')).id} verified`);
}

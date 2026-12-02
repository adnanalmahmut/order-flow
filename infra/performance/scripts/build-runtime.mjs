import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPerfEnv, REPO_ROOT } from '../lib/env.mjs';

function parseArgs(argv) {
  let ref = null;
  let tag = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--ref' && argv[i + 1]) {
      ref = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--tag' && argv[i + 1]) {
      tag = argv[i + 1];
      i += 1;
    }
  }
  return { ref, tag };
}

function sanitizeImageTag(ref) {
  return `orderflow-perf-runtime:${ref.replace(/[^A-Za-z0-9._-]/g, '-')}`;
}

export function buildPerfRuntime(options = {}) {
  const env = loadPerfEnv();
  const ref = options.ref ?? null;
  const imageTag =
    options.tag ?? (ref ? sanitizeImageTag(ref) : env.PERF_RUNTIME_IMAGE);
  const dockerfilePath = resolve(
    REPO_ROOT,
    'infra/performance/docker/Dockerfile.runtime',
  );

  let contextDir = REPO_ROOT;
  let tempWorktree = null;

  try {
    if (ref) {
      tempWorktree = mkdtempSync(resolve(tmpdir(), 'orderflow-perf-ref-'));
      execFileSync(
        'git',
        ['worktree', 'add', '--detach', tempWorktree, ref],
        { cwd: REPO_ROOT, stdio: 'inherit' },
      );
      contextDir = tempWorktree;
    }

    const commitSha = execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], {
      cwd: contextDir,
      encoding: 'utf8',
    }).trim();
    const buildVersion = ref ? `${ref}-${commitSha}` : commitSha;

    const result = spawnSync(
      'docker',
      [
        'build',
        '-f',
        dockerfilePath,
        '-t',
        imageTag,
        '--build-arg',
        `ORDERFLOW_BUILD_VERSION=${buildVersion}`,
        contextDir,
      ],
      { stdio: 'inherit' },
    );

    if (result.status !== 0) {
      throw new Error(
        `docker build failed for image ${imageTag} (exit ${result.status})`,
      );
    }

    return { imageTag, buildVersion, commitSha, ref };
  } finally {
    if (tempWorktree) {
      spawnSync(
        'git',
        ['worktree', 'remove', '--force', tempWorktree],
        { cwd: REPO_ROOT, stdio: 'inherit' },
      );
      rmSync(tempWorktree, { recursive: true, force: true });
    }
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  const info = buildPerfRuntime(args);
  console.log(JSON.stringify({ event: 'perf_runtime_built', ...info }));
}

import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Keeps the suite inside Better Auth's per-client limits instead of tripping
// them: every browser in the run shares one client address, and Better Auth
// allows 3 requests per path until 10 s pass without one (its rate limiter
// resets a counter only after a quiet window; refused requests do not count).
// The application's limits stay unchanged and are tested separately.
const MAX = 3;
const QUIET_MS = 10_500;
const PACING_FILE =
  process.env.E2E_AUTH_PACING_FILE ??
  join(tmpdir(), 'orderflow-e2e-auth-pacing.json');

export type AuthPath = 'sign-in' | 'sign-up' | 'change-password';

interface PacingEntry {
  count: number;
  last: number;
}

const state = new Map<AuthPath, PacingEntry>();

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function readPersistedState(): Partial<Record<AuthPath, PacingEntry>> {
  try {
    const parsed = JSON.parse(readFileSync(PACING_FILE, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function readLatestEntry(path: AuthPath): PacingEntry {
  const mem = state.get(path) ?? { count: 0, last: 0 };
  const disk = readPersistedState()[path];
  if (
    disk &&
    typeof disk.count === 'number' &&
    typeof disk.last === 'number' &&
    disk.last >= mem.last
  ) {
    return disk;
  }
  return mem;
}

function writeEntry(path: AuthPath, entry: PacingEntry): void {
  state.set(path, entry);
  try {
    const next = { ...readPersistedState(), [path]: entry };
    const tmp = `${PACING_FILE}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(next), 'utf8');
    renameSync(tmp, PACING_FILE);
  } catch {
    // Best-effort cross-process persistence; in-memory state remains active.
  }
}

/** Waits, if needed, so that one more request to `path` stays within the limit. */
export async function paceAuth(path: AuthPath): Promise<void> {
  let entry = readLatestEntry(path);
  if (Date.now() - entry.last >= QUIET_MS) entry = { count: 0, last: 0 };
  if (entry.count >= MAX) {
    await sleep(entry.last + QUIET_MS - Date.now());
    entry = { count: 0, last: 0 };
  }
  writeEntry(path, { count: entry.count + 1, last: Date.now() });
}

/** Records that a test exhausted the limit on purpose, so the next request waits it out. */
export function markAuthLimitReached(path: AuthPath): void {
  writeEntry(path, { count: MAX, last: Date.now() });
}

// Keeps the suite inside Better Auth's per-client limits instead of tripping
// them: every browser in the run shares one client address, and Better Auth
// allows 3 requests per path until 10 s pass without one (its rate limiter
// resets a counter only after a quiet window; refused requests do not count).
// The application's limits stay unchanged and are tested separately.
const MAX = 3;
const QUIET_MS = 10_500;

export type AuthPath = 'sign-in' | 'sign-up' | 'change-password';

const state = new Map<AuthPath, { count: number; last: number }>();

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits, if needed, so that one more request to `path` stays within the limit. */
export async function paceAuth(path: AuthPath): Promise<void> {
  let entry = state.get(path) ?? { count: 0, last: 0 };
  if (Date.now() - entry.last >= QUIET_MS) entry = { count: 0, last: 0 };
  if (entry.count >= MAX) {
    await sleep(entry.last + QUIET_MS - Date.now());
    entry = { count: 0, last: 0 };
  }
  state.set(path, { count: entry.count + 1, last: Date.now() });
}

/** Records that a test exhausted the limit on purpose, so the next request waits it out. */
export function markAuthLimitReached(path: AuthPath): void {
  state.set(path, { count: MAX, last: Date.now() });
}

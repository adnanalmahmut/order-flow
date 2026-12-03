import { adminClient, organizationClient } from 'better-auth/client/plugins';
import { createAuthClient } from 'better-auth/client';

import { apiFetch } from './fetcher';
import { ApiProblem } from './problem';
import type { Session } from './session';

/**
 * Better Auth client on the application's own origin (`/api/auth`, proxied).
 * Actions throw ApiProblem; the session is read through TanStack Query.
 */
export const authClient = createAuthClient({
  basePath: '/api/auth',
  plugins: [adminClient(), organizationClient()],
  fetchOptions: { credentials: 'same-origin' },
});

interface BetterAuthResult<T> {
  data: T | null;
  error: {
    status: number;
    code?: string;
    message?: string;
    statusText?: string;
  } | null;
}

/** Unwraps a Better Auth `{ data, error }` result into data or a thrown ApiProblem. */
export async function authAction<T>(
  call: Promise<BetterAuthResult<T>>,
): Promise<T> {
  let result: BetterAuthResult<T>;
  try {
    result = await call;
  } catch {
    throw new ApiProblem(
      0,
      'NETWORK_ERROR',
      'Could not reach the server.',
      'network',
    );
  }
  if (result.error) {
    const { status, code, message, statusText } = result.error;
    throw new ApiProblem(
      status,
      code ?? `HTTP_${status}`,
      status >= 500
        ? 'The service is temporarily unavailable.'
        : (message ?? statusText ?? 'Request failed.'),
      'auth',
    );
  }
  return result.data as T;
}

/** The current session, or null when signed out. */
export function fetchSession(signal?: AbortSignal): Promise<Session | null> {
  return apiFetch<Session | null>('/api/auth/get-session', { signal });
}

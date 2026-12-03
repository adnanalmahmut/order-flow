import 'server-only';

import { headers } from 'next/headers';

import { apiFetch } from './fetcher';
import { ApiProblem } from './problem';
import { redactTokens, trustedClientIp } from './proxy';
import type { Session } from './session';

/**
 * Request options for server-side API calls on behalf of the current visitor:
 * their cookie and, when the edge vouches for it, their address. Responses are
 * never cached across users.
 */
export async function serverRequestInit(
  edgeToken = process.env.ORDERFLOW_EDGE_TOKEN,
): Promise<RequestInit> {
  const incoming = await headers();
  const forwarded = new Headers();
  const cookie = incoming.get('cookie');
  if (cookie) forwarded.set('cookie', cookie);
  const clientIp = trustedClientIp(incoming, edgeToken);
  if (clientIp) forwarded.set('x-forwarded-for', clientIp);
  return { headers: forwarded, cache: 'no-store' };
}

/** The visitor's session for server rendering, without the session token. */
export async function getServerSession(): Promise<Session | null> {
  try {
    const session = await apiFetch<Session | null>(
      '/api/auth/get-session',
      await serverRequestInit(),
    );
    return session ? (redactTokens(session) as Session) : null;
  } catch (error) {
    if (error instanceof ApiProblem && error.status === 401) return null;
    throw error;
  }
}

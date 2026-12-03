import 'server-only';

import { getServerSession } from '@repo/api-client/server';
import type { Session } from '@repo/api-client/session';
import { hasGlobalPermission } from '@repo/authz-policy';

export type ConsoleAccess =
  | { kind: 'anonymous' }
  | { kind: 'forbidden'; session: Session }
  | { kind: 'granted'; session: Session };

/**
 * Who may see the console shell. UX only: every admin API call is authorized
 * again by the API, which is the authority.
 */
export async function getConsoleAccess(): Promise<ConsoleAccess> {
  const session = await getServerSession();
  if (!session) return { kind: 'anonymous' };
  return hasGlobalPermission(session.user.role, 'merchantApplication', 'list')
    ? { kind: 'granted', session }
    : { kind: 'forbidden', session };
}

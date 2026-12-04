import { GLOBAL_ROLES } from '@repo/authz-policy';
import {
  APIError,
  createAuthMiddleware,
  getSessionFromCtx,
} from 'better-auth/api';
import { eq } from 'drizzle-orm';

import type { Database } from '../database/database.types.js';
import * as schema from '../database/schema/index.js';

/**
 * Better Auth admin endpoints that act on another user. The admin plugin
 * checks only the caller's own permissions, so a platform `admin` could ban,
 * edit or sign out a `super_admin`. These paths are refused when the target
 * holds `super_admin` and the caller does not.
 */
const TARGETED_BY_USER_ID = new Set([
  '/admin/ban-user',
  '/admin/unban-user',
  '/admin/update-user',
  '/admin/set-role',
  '/admin/set-user-password',
  '/admin/revoke-user-sessions',
  '/admin/remove-user',
  '/admin/impersonate-user',
]);
const TARGETED_BY_SESSION_TOKEN = '/admin/revoke-user-session';

export function holdsSuperAdmin(role: unknown): boolean {
  return (
    typeof role === 'string' &&
    role
      .split(',')
      .map((name) => name.trim())
      .includes(GLOBAL_ROLES.SUPER_ADMIN)
  );
}

async function targetRole(
  db: Database,
  path: string,
  body: Record<string, unknown>,
): Promise<string | null | undefined> {
  if (TARGETED_BY_USER_ID.has(path) && typeof body.userId === 'string') {
    const [row] = await db
      .select({ role: schema.user.role })
      .from(schema.user)
      .where(eq(schema.user.id, body.userId));
    return row?.role;
  }
  if (
    path === TARGETED_BY_SESSION_TOKEN &&
    typeof body.sessionToken === 'string'
  ) {
    const [row] = await db
      .select({ role: schema.user.role })
      .from(schema.session)
      .innerJoin(schema.user, eq(schema.user.id, schema.session.userId))
      .where(eq(schema.session.token, body.sessionToken));
    return row?.role;
  }
  return undefined;
}

export function protectSuperAdmins(db: Database) {
  return createAuthMiddleware(async (ctx) => {
    if (
      !TARGETED_BY_USER_ID.has(ctx.path) &&
      ctx.path !== TARGETED_BY_SESSION_TOKEN
    )
      return;
    const body = (ctx.body ?? {}) as Record<string, unknown>;
    const session = await getSessionFromCtx(ctx);
    // Unauthenticated calls fall through to the plugin, which rejects them.
    if (!session) return;
    if (ctx.path === '/admin/set-role' && body.userId === session.user.id) {
      // Keeps the platform from losing its last super administrator by accident.
      throw new APIError('FORBIDDEN', {
        message: 'You cannot change your own role.',
        code: 'YOU_CANNOT_CHANGE_YOUR_OWN_ROLE',
      });
    }
    if (holdsSuperAdmin(session.user.role)) return;
    if (holdsSuperAdmin(await targetRole(db, ctx.path, body))) {
      throw new APIError('FORBIDDEN', {
        message: 'Only a super administrator can manage this account.',
        code: 'SUPER_ADMIN_PROTECTED',
      });
    }
  });
}

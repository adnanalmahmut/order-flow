import {
  globalRoleDefinitions,
  globalStatements,
  organizationRoleDefinitions,
  organizationStatements,
  type GlobalStatements,
  type OrganizationStatements,
  type RoleDefinition,
} from '@repo/authz-policy';
import type { AccessControl, Role } from 'better-auth/plugins/access';
import { createAccessControl } from 'better-auth/plugins/access';

export const globalAccessControl = createAccessControl(globalStatements);

export const organizationAccessControl = createAccessControl(
  organizationStatements,
);

/**
 * Compiles canonical `@repo/authz-policy` definitions into Better Auth runtime roles.
 */
function buildRoles<
  S extends GlobalStatements | OrganizationStatements,
  R extends string,
>(
  ac: AccessControl<S>,
  definitions: Record<R, RoleDefinition<S>>,
): Record<R, Role> {
  const entries = Object.entries(definitions) as [R, RoleDefinition<S>][];
  return Object.fromEntries(
    entries.map(([roleName, def]) => [
      roleName,
      ac.newRole(
        def.permissions as unknown as Parameters<typeof ac.newRole>[0],
      ),
    ]),
  ) as Record<R, Role>;
}

export const globalRoles = buildRoles(
  globalAccessControl,
  globalRoleDefinitions,
);

export const organizationRoles = buildRoles(
  organizationAccessControl,
  organizationRoleDefinitions,
);

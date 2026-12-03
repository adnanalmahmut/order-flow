import {
  globalRoleDefinitions,
  type GlobalResource,
  type GlobalStatements,
} from './global.js';
import {
  organizationRoleDefinitions,
  type OrganizationResource,
  type OrganizationStatements,
} from './organization.js';
import type {
  ActionsOf,
  ResourceOf,
  RoleDefinition,
  Statement,
} from './statements.js';

/**
 * Evaluates a role value the same way the API does: a comma-separated value
 * grants an action when any listed role grants it. Unknown roles grant
 * nothing here (the API rejects them), so callers fail closed.
 *
 * For hiding or disabling UI only. The API remains the authority.
 */
function hasPermission<T extends Statement, R extends ResourceOf<T>>(
  definitions: Record<string, RoleDefinition<T>>,
  roleValue: string | null | undefined,
  resource: R,
  action: ActionsOf<T, R>,
): boolean {
  if (typeof roleValue !== 'string') return false;
  const names = roleValue.split(',').map((name) => name.trim());
  if (names.some((name) => !Object.hasOwn(definitions, name))) return false;
  return names.some((name) => {
    const granted = definitions[name]!.permissions[resource] as
      | readonly string[]
      | undefined;
    return granted?.includes(action) ?? false;
  });
}

export function hasGlobalPermission<R extends GlobalResource>(
  role: string | null | undefined,
  resource: R,
  action: ActionsOf<GlobalStatements, R>,
): boolean {
  return hasPermission(globalRoleDefinitions, role, resource, action);
}

export function hasOrganizationPermission<R extends OrganizationResource>(
  role: string | null | undefined,
  resource: R,
  action: ActionsOf<OrganizationStatements, R>,
): boolean {
  return hasPermission(organizationRoleDefinitions, role, resource, action);
}

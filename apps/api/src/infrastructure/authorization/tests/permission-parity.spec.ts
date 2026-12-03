import {
  globalRoleDefinitions,
  globalStatements,
  hasGlobalPermission,
  hasOrganizationPermission,
  organizationRoleDefinitions,
  organizationStatements,
  type Statement,
} from '@repo/authz-policy';
import { describe, expect, it } from 'vitest';

import { AuthorizationService } from '../authorization.service.js';

// Frontends hide controls with the pure helpers; this proves they agree with
// the API's Better Auth evaluation for every role, role pair and permission.
const service = new AuthorizationService({} as never);

function roleValues(definitions: Record<string, unknown>): string[] {
  const names = Object.keys(definitions);
  const pairs = names.flatMap((a, i) =>
    names.slice(i + 1).map((b) => `${a},${b}`),
  );
  return [...names, ...pairs];
}

function permissions(statements: Statement): Array<[string, string]> {
  return Object.entries(statements).flatMap(([resource, actions]) =>
    actions.map((action): [string, string] => [resource, action]),
  );
}

describe('permission helpers match API evaluation', () => {
  it.each(roleValues(globalRoleDefinitions))('global role %s', (role) => {
    for (const [resource, action] of permissions(globalStatements)) {
      expect(
        hasGlobalPermission(role, resource as never, action as never),
        `${role} ${resource}:${action}`,
      ).toBe(service.canPlatform(role, { [resource]: [action] }));
    }
  });

  it.each(roleValues(organizationRoleDefinitions))(
    'organization role %s',
    (role) => {
      for (const [resource, action] of permissions(organizationStatements)) {
        expect(
          hasOrganizationPermission(role, resource as never, action as never),
          `${role} ${resource}:${action}`,
        ).toBe(service.canOrganization(role, { [resource]: [action] }));
      }
    },
  );

  it('fails closed for missing and unknown roles, which the API rejects', () => {
    expect(hasGlobalPermission(null, 'payment', 'read')).toBe(false);
    expect(hasGlobalPermission('auditor', 'payment', 'read')).toBe(false);
    expect(hasGlobalPermission('admin,auditor', 'payment', 'read')).toBe(false);
    expect(() =>
      service.canPlatform('auditor', { payment: ['read'] }),
    ).toThrow();
    expect(hasOrganizationPermission(undefined, 'order', 'read')).toBe(false);
  });
});

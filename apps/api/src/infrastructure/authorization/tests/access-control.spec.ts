import {
  DEFAULT_GLOBAL_ROLE,
  DEFAULT_ORG_CREATOR_ROLE,
  GLOBAL_ADMIN_ROLES,
  GLOBAL_ROLES,
  globalRoleDefinitions,
  globalStatements,
  ORGANIZATION_ROLES,
  organizationRoleDefinitions,
  organizationStatements,
  type Statement,
} from '@repo/authz-policy';
import { describe, expect, it } from 'vitest';
import { globalRoles, organizationRoles } from '../access-control.js';

type AnyDefinitions = Record<
  string,
  { permissions: Record<string, readonly string[] | undefined> }
>;

function permissionEntries(
  definitions: AnyDefinitions,
): Array<[string, string, string]> {
  const entries: Array<[string, string, string]> = [];

  for (const [roleName, definition] of Object.entries(definitions)) {
    for (const [resource, actions] of Object.entries(definition.permissions)) {
      for (const action of actions ?? []) {
        entries.push([roleName, resource, action]);
      }
    }
  }

  return entries;
}

function describeVocabulary(
  scope: string,
  definitions: AnyDefinitions,
  statements: Statement,
) {
  describe(`${scope} vocabulary`, () => {
    it.each(permissionEntries(definitions))(
      '%s grants %s:%s, which the statements declare',
      (_roleName, resource, action) => {
        expect(Object.hasOwn(statements, resource)).toBe(true);
        expect(statements[resource]).toContain(action);
      },
    );

    it('declares no empty action list', () => {
      for (const actions of Object.values(statements)) {
        expect(actions.length).toBeGreaterThan(0);
      }
    });
  });
}

describe('access control policy', () => {
  describeVocabulary(
    'platform',
    globalRoleDefinitions as unknown as AnyDefinitions,
    globalStatements,
  );

  describeVocabulary(
    'organization',
    organizationRoleDefinitions as unknown as AnyDefinitions,
    organizationStatements,
  );

  describe('compiled registries', () => {
    it('exposes exactly the declared platform roles', () => {
      expect(Object.keys(globalRoles).sort()).toEqual(
        Object.values(GLOBAL_ROLES).sort(),
      );
    });

    it('exposes exactly the declared organization roles', () => {
      expect(Object.keys(organizationRoles).sort()).toEqual(
        Object.values(ORGANIZATION_ROLES).sort(),
      );
    });

    it('compiles every platform and organization role', () => {
      for (const role of [
        ...Object.values(globalRoles),
        ...Object.values(organizationRoles),
      ]) {
        expect(typeof role.authorize).toBe('function');
      }
    });

    it('carries the declared grants through compilation', () => {
      expect(
        globalRoles.super_admin.authorize({ user: ['delete'] }).success,
      ).toBe(true);
      expect(globalRoles.admin.authorize({ user: ['delete'] }).success).toBe(
        false,
      );
      expect(
        organizationRoles.owner.authorize({ organization: ['update'] }).success,
      ).toBe(true);
      expect(
        organizationRoles.member.authorize({ organization: ['update'] })
          .success,
      ).toBe(false);
    });
  });

  describe('defaults', () => {
    it('points defaults at known roles and grants default user no permissions', () => {
      expect(Object.hasOwn(globalRoleDefinitions, DEFAULT_GLOBAL_ROLE)).toBe(
        true,
      );
      expect(
        Object.hasOwn(organizationRoleDefinitions, DEFAULT_ORG_CREATOR_ROLE),
      ).toBe(true);
      for (const role of GLOBAL_ADMIN_ROLES) {
        expect(Object.hasOwn(globalRoleDefinitions, role)).toBe(true);
      }
      expect(globalRoleDefinitions[DEFAULT_GLOBAL_ROLE].permissions).toEqual(
        {},
      );
    });
  });
});

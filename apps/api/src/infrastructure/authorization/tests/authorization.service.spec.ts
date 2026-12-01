import { getDrizzleToken } from '@nestjs/drizzle';
import { Test, type TestingModule } from '@nestjs/testing';
import type {
  GlobalPermissions,
  OrganizationPermissions,
} from '@repo/authz-policy';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  assertAuthorizationPolicy,
  AuthorizationService,
} from '../authorization.service.js';
import { AuthorizationFailedException } from '../exceptions/authorization-failed.exception.js';
import {
  expectAuthorizationFailure,
  expectAuthorizationFailureAsync,
} from './authorization-failure.js';

function createDatabaseStub() {
  const limit = vi.fn();
  const where = vi.fn(() => ({ limit }));
  const from = vi.fn(() => ({ where }));
  const select = vi.fn(() => ({ from }));

  return { db: { select }, select, from, where, limit };
}

describe('AuthorizationService', () => {
  let service: AuthorizationService;
  let database: ReturnType<typeof createDatabaseStub>;

  beforeEach(async () => {
    vi.clearAllMocks();
    database = createDatabaseStub();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthorizationService,
        { provide: getDrizzleToken(), useValue: database.db },
      ],
    }).compile();

    service = module.get<AuthorizationService>(AuthorizationService);
  });

  describe('canPlatform', () => {
    it.each([
      ['super_admin', { user: ['delete'] }, true],
      ['super_admin', { user: ['impersonate'], session: ['revoke'] }, true],
      ['super_admin', { organization: ['create'] }, true],
      ['super_admin', { payment: ['list', 'read', 'reconcile'] }, true],
      ['admin', { user: ['list'] }, true],
      ['admin', { user: ['ban'], session: ['revoke'] }, true],
      ['admin', { organization: ['update'] }, true],
      ['admin', { payment: ['list', 'read', 'reconcile'] }, true],
      ['admin', { user: ['delete'] }, false],
      ['admin', { user: ['set-role'] }, false],
      ['admin', { user: ['impersonate'] }, false],
      ['user', { user: ['list'] }, false],
      ['user', { organization: ['read'] }, false],
      ['user', { session: ['list'] }, false],
      ['user', { payment: ['list'] }, false],
      ['user', { payment: ['read'] }, false],
      ['user', { payment: ['reconcile'] }, false],
    ] as Array<[string, GlobalPermissions, boolean]>)(
      '%s asked for %o returns %s',
      (role, permissions, expected) => {
        expect(service.canPlatform(role, permissions)).toBe(expected);
      },
    );

    it('requires every requested action and resource', () => {
      expect(service.canPlatform('admin', { user: ['list', 'delete'] })).toBe(
        false,
      );
      expect(
        service.canPlatform('admin', {
          session: ['list'],
          user: ['impersonate'],
        }),
      ).toBe(false);
    });
  });

  describe('canOrganization', () => {
    it.each([
      ['owner', { organization: ['update'] }, true],
      ['owner', { member: ['delete'], invitation: ['cancel'] }, true],
      ['owner', { member: ['read'] }, true],
      ['admin', { organization: ['update'] }, true],
      ['admin', { member: ['create'] }, true],
      ['admin', { invitation: ['cancel'] }, true],
      ['member', { member: ['read'] }, true],
      ['member', { member: ['create'] }, false],
      ['member', { member: ['delete'] }, false],
      ['member', { organization: ['update'] }, false],
      ['member', { invitation: ['create'] }, false],
      ['member', { invitation: ['read'] }, false],
    ] as Array<[string, OrganizationPermissions, boolean]>)(
      '%s asked for %o returns %s',
      (role, permissions, expected) => {
        expect(service.canOrganization(role, permissions)).toBe(expected);
      },
    );

    it('rejects a platform action on the shared organization resource', () => {
      expectAuthorizationFailure(
        () =>
          service.canOrganization('owner', {
            organization: ['create'],
          } as unknown as OrganizationPermissions),
        'invalid_policy',
      );
    });
  });

  describe('role and payload validation', () => {
    it.each([
      ['unknown name', 'ghost'],
      ['empty string', ''],
      ['whitespace only', '   '],
      ['separator only', ','],
      ['trailing separator', 'admin,'],
      ['leading separator', ',admin'],
      ['one unknown name among valid ones', 'admin,ghost'],
      ['prototype key __proto__', '__proto__'],
      ['prototype key constructor', 'constructor'],
      ['prototype key toString', 'toString'],
    ])('rejects %s', (_label, role) => {
      expectAuthorizationFailure(
        () => service.canPlatform(role, { user: ['list'] }),
        'unknown_role',
      );
    });

    it.each([
      ['null', null],
      ['undefined', undefined],
      ['number', 42],
      ['object', {}],
      ['array', ['admin']],
    ])('rejects %s role field', (_label, role) => {
      expectAuthorizationFailure(
        () => service.canPlatform(role as never, { user: ['list'] }),
        'unknown_role',
      );
    });

    it.each([
      ['empty object', {}],
      ['empty action list', { user: [] }],
      ['unknown action', { user: ['fly'] }],
      ['unknown resource', { ghost: ['read'] }],
      ['resource from other scope', { member: ['read'] }],
      ['null payload', null],
    ])('rejects invalid permission payload: %s', (_label, permissions) => {
      expectAuthorizationFailure(
        () => service.canPlatform('super_admin', permissions as never),
        'invalid_policy',
      );
    });

    it('validates assertAuthorizationPolicy shapes', () => {
      expect(() =>
        assertAuthorizationPolicy({
          scope: 'platform',
          permissions: { user: ['list'] },
        }),
      ).not.toThrow();

      expectAuthorizationFailure(
        () =>
          assertAuthorizationPolicy({
            scope: 'tenant',
            permissions: { user: ['list'] },
          }),
        'invalid_policy',
      );
    });
  });

  describe('findMembership', () => {
    it('returns the membership row or null', async () => {
      database.limit.mockResolvedValueOnce([{ id: 'member-1', role: 'owner' }]);
      await expect(service.findMembership('user-1', 'org-1')).resolves.toEqual({
        id: 'member-1',
        role: 'owner',
      });

      database.limit.mockResolvedValueOnce([]);
      await expect(
        service.findMembership('user-1', 'org-1'),
      ).resolves.toBeNull();
    });

    it('translates driver errors without leaking details', async () => {
      database.limit.mockRejectedValue(
        new Error('duplicate key value violates unique constraint "secret"'),
      );

      const failure = await expectAuthorizationFailureAsync(
        () => service.findMembership('user-1', 'org-1'),
        'membership_lookup_failed',
      );

      expect(JSON.stringify(failure.getResponse())).not.toContain('secret');
    });
  });
});

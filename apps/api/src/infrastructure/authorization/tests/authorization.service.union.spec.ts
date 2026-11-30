import { getDrizzleToken } from '@nestjs/drizzle';
import { Test, type TestingModule } from '@nestjs/testing';
import type {
  GlobalPermissions,
  OrganizationPermissions,
} from '@repo/authz-policy';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthorizationService } from '../authorization.service.js';
import { AuthorizationFailedException } from '../exceptions/authorization-failed.exception.js';
import { expectAuthorizationFailure } from './authorization-failure.js';

vi.mock('../access-control.js', async () => {
  const { createAccessControl } = await import('better-auth/plugins/access');
  const { globalStatements, organizationStatements } =
    await import('@repo/authz-policy');

  const globalAccessControl = createAccessControl(globalStatements);
  const organizationAccessControl = createAccessControl(organizationStatements);

  return {
    globalAccessControl,
    organizationAccessControl,
    globalRoles: {
      creator: globalAccessControl.newRole({ user: ['create'] }),
      auditor: globalAccessControl.newRole({ session: ['list'] }),
      lister: globalAccessControl.newRole({ user: ['list'] }),
      broken: {
        authorize: () => {
          throw new Error('compiled role failure');
        },
      },
    },
    organizationRoles: {
      inviter: organizationAccessControl.newRole({ invitation: ['create'] }),
      reader: organizationAccessControl.newRole({ member: ['read'] }),
    },
  };
});

describe('AuthorizationService — multi-role union', () => {
  let service: AuthorizationService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthorizationService,
        { provide: getDrizzleToken(), useValue: { select: vi.fn() } },
      ],
    }).compile();

    service = module.get<AuthorizationService>(AuthorizationService);
  });

  it('allows platform union across disjoint roles and actions', () => {
    const required: GlobalPermissions = {
      user: ['create'],
      session: ['list'],
    };
    expect(service.canPlatform('creator,auditor', required)).toBe(true);
    expect(service.canPlatform('auditor,creator', required)).toBe(true);
    expect(service.canPlatform('creator', required)).toBe(false);
    expect(
      service.canPlatform('creator,lister', { user: ['create', 'list'] }),
    ).toBe(true);
  });

  it('allows organization union across disjoint roles', () => {
    const required: OrganizationPermissions = {
      invitation: ['create'],
      member: ['read'],
    };
    expect(service.canOrganization('inviter,reader', required)).toBe(true);
    expect(service.canOrganization('inviter', required)).toBe(false);
  });

  it('fails closed when a compiled role throws', () => {
    const failure = expectAuthorizationFailure(
      () => service.canPlatform('broken', { user: ['create'] }),
      'permission_evaluation_failed',
    );
    expect(JSON.stringify(failure.getResponse())).not.toContain(
      'compiled role failure',
    );
    expect(() =>
      service.canPlatform('broken,creator', { user: ['create'] }),
    ).toThrow(AuthorizationFailedException);
  });
});

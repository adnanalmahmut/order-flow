import {
  SetMetadata,
  UnauthorizedException,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AllowAnonymous } from '@thallesp/nestjs-better-auth';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AUTHORIZATION_POLICY_KEY } from '../authorization.constants.js';
import { AuthorizationGuard } from '../authorization.guard.js';
import type { AuthorizationService } from '../authorization.service.js';
import type {
  AuthorizationContext,
  OrganizationMembership,
} from '../authorization.types.js';
import { Authorize } from '../authorize.decorator.js';
import { AuthorizationFailedException } from '../exceptions/authorization-failed.exception.js';
import { GlobalForbiddenException } from '../exceptions/global-forbidden.exception.js';
import { OrganizationForbiddenException } from '../exceptions/organization-forbidden.exception.js';
import { OrganizationScopeInvalidException } from '../exceptions/organization-scope-invalid.exception.js';
import { OrganizationScopeMissingException } from '../exceptions/organization-scope-missing.exception.js';
import { expectAuthorizationFailureAsync } from './authorization-failure.js';

class UndecoratedRoute {
  handler() {}
}

class PlatformRoute {
  @Authorize({ scope: 'platform', permissions: { user: ['list'] } })
  handler() {}
}

class OrganizationRoute {
  @Authorize({ scope: 'organization', permissions: { member: ['read'] } })
  handler() {}
}

@Authorize({ scope: 'organization', permissions: { member: ['read'] } })
class MethodOverridesToPlatform {
  @Authorize({ scope: 'platform', permissions: { user: ['list'] } })
  handler() {}
}

class AnonymousAndAuthorized {
  @AllowAnonymous()
  @Authorize({ scope: 'platform', permissions: { user: ['delete'] } })
  handler() {}
}

@AllowAnonymous()
class AnonymousControllerWithAuthorizedMethod {
  @Authorize({ scope: 'organization', permissions: { member: ['read'] } })
  handler() {}
}

@Authorize({ scope: 'organization', permissions: { member: ['read'] } })
class AuthorizedControllerWithAnonymousMethod {
  @AllowAnonymous()
  handler() {}
}

class MalformedPolicyRoute {
  @SetMetadata(AUTHORIZATION_POLICY_KEY, { scope: 'tenant' })
  handler() {}
}

interface TestRequest {
  params?: unknown;
  session?: unknown;
  authorization?: AuthorizationContext;
}

function createRequest(overrides: Partial<TestRequest> = {}): TestRequest {
  return {
    params: { organizationId: 'org-a' },
    session: {
      session: { id: 'session-1' },
      user: { id: 'user-1', role: 'admin' },
    },
    ...overrides,
  };
}

function createContext(
  route: { new (): { handler: () => void } },
  request: unknown,
  type = 'http',
): ExecutionContext {
  return {
    getType: () => type,
    getClass: () => route,
    getHandler: () => route.prototype.handler,
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

describe('AuthorizationGuard', () => {
  let guard: AuthorizationGuard;
  let authorization: {
    canPlatform: ReturnType<typeof vi.fn>;
    canOrganization: ReturnType<typeof vi.fn>;
    findMembership: ReturnType<typeof vi.fn>;
  };

  const membership: OrganizationMembership = { id: 'member-1', role: 'member' };

  beforeEach(() => {
    vi.clearAllMocks();
    authorization = {
      canPlatform: vi.fn().mockReturnValue(true),
      canOrganization: vi.fn().mockReturnValue(true),
      findMembership: vi.fn().mockResolvedValue(membership),
    };
    guard = new AuthorizationGuard(
      new Reflector(),
      authorization as unknown as AuthorizationService,
    );
  });

  it('passes through undecorated routes without consulting authorization', async () => {
    const request = createRequest();
    await expect(
      guard.canActivate(createContext(UndecoratedRoute, request)),
    ).resolves.toBe(true);
    expect(authorization.canPlatform).not.toHaveBeenCalled();
    expect(request.authorization).toBeUndefined();
  });

  it('evaluates platform scope and publishes frozen context', async () => {
    const request = createRequest();
    await expect(
      guard.canActivate(createContext(PlatformRoute, request)),
    ).resolves.toBe(true);
    expect(request.authorization).toEqual({ scope: 'platform' });
    expect(Object.isFrozen(request.authorization)).toBe(true);

    authorization.canPlatform.mockReturnValue(false);
    await expect(
      guard.canActivate(createContext(PlatformRoute, createRequest())),
    ).rejects.toBeInstanceOf(GlobalForbiddenException);
  });

  it('evaluates organization scope and discards forged contexts', async () => {
    const request = createRequest({
      authorization: {
        scope: 'organization',
        userId: 'someone-else',
        organizationId: 'org-a',
        membership: { id: 'forged', role: 'owner' },
      },
    });

    await guard.canActivate(createContext(OrganizationRoute, request));
    expect(request.authorization).toEqual({
      scope: 'organization',
      userId: 'user-1',
      organizationId: 'org-a',
      membership: { id: 'member-1', role: 'member' },
    });
    expect(Object.isFrozen(request.authorization)).toBe(true);

    authorization.findMembership.mockResolvedValue(null);
    const deniedReq = createRequest({
      authorization: { scope: 'platform' },
    });
    await expect(
      guard.canActivate(createContext(OrganizationRoute, deniedReq)),
    ).rejects.toBeInstanceOf(OrganizationForbiddenException);
    expect(deniedReq.authorization).toBeUndefined();
  });

  it('validates :organizationId parameter and session presence', async () => {
    await expect(
      guard.canActivate(
        createContext(OrganizationRoute, createRequest({ params: {} })),
      ),
    ).rejects.toBeInstanceOf(OrganizationScopeMissingException);

    await expect(
      guard.canActivate(
        createContext(
          OrganizationRoute,
          createRequest({ params: { organizationId: ' org-a ' } }),
        ),
      ),
    ).rejects.toBeInstanceOf(OrganizationScopeInvalidException);

    await expect(
      guard.canActivate(
        createContext(PlatformRoute, createRequest({ session: undefined })),
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects non-http transport and malformed metadata', async () => {
    await expectAuthorizationFailureAsync(
      () =>
        guard.canActivate(createContext(PlatformRoute, createRequest(), 'rpc')),
      'unsupported_transport',
    );
    await expectAuthorizationFailureAsync(
      () =>
        guard.canActivate(createContext(MalformedPolicyRoute, createRequest())),
      'invalid_policy',
    );
  });

  it('overrides controller policy and caches membership per request', async () => {
    const platformOverrideReq = createRequest({ params: {} });
    await guard.canActivate(
      createContext(MethodOverridesToPlatform, platformOverrideReq),
    );
    expect(platformOverrideReq.authorization).toEqual({ scope: 'platform' });

    const cachedReq = createRequest();
    const ctx = createContext(OrganizationRoute, cachedReq);
    await guard.canActivate(ctx);
    await guard.canActivate(ctx);
    expect(authorization.findMembership).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['on the same method', AnonymousAndAuthorized],
    ['on class and method', AnonymousControllerWithAuthorizedMethod],
    [
      'on authorized class and anonymous method',
      AuthorizedControllerWithAnonymousMethod,
    ],
  ])(
    'fails closed when @AllowAnonymous conflicts with @Authorize %s',
    async (_label, route) => {
      const req = createRequest();
      await expectAuthorizationFailureAsync(
        () => guard.canActivate(createContext(route, req)),
        'conflicting_access_policy',
      );
      expect(authorization.canPlatform).not.toHaveBeenCalled();
      expect(authorization.canOrganization).not.toHaveBeenCalled();
      expect(authorization.findMembership).not.toHaveBeenCalled();
      expect(req.authorization).toBeUndefined();
    },
  );
});

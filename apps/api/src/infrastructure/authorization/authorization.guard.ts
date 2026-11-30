import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import {
  ALLOW_ANONYMOUS_METADATA_KEY,
  AUTHORIZATION_POLICY_KEY,
  ORGANIZATION_ID_PARAM,
} from './authorization.constants.js';
import {
  assertAuthorizationPolicy,
  AuthorizationService,
} from './authorization.service.js';
import type {
  AuthenticatedRequest,
  OrganizationMembership,
} from './authorization.types.js';
import { AuthorizationFailedException } from './exceptions/authorization-failed.exception.js';
import { GlobalForbiddenException } from './exceptions/global-forbidden.exception.js';
import { OrganizationForbiddenException } from './exceptions/organization-forbidden.exception.js';
import { OrganizationScopeInvalidException } from './exceptions/organization-scope-invalid.exception.js';
import { OrganizationScopeMissingException } from './exceptions/organization-scope-missing.exception.js';

@Injectable()
export class AuthorizationGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(AuthorizationService)
    private readonly authorization: AuthorizationService,
  ) {}

  private readonly membershipCache = new WeakMap<
    AuthenticatedRequest,
    {
      userId: string;
      organizationId: string;
      membership: OrganizationMembership;
    }
  >();

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(
      ALLOW_ANONYMOUS_METADATA_KEY,
      [context.getHandler(), context.getClass()],
    );
    const policy = this.reflector.getAllAndOverride<unknown>(
      AUTHORIZATION_POLICY_KEY,
      [context.getHandler(), context.getClass()],
    );

    if (isPublic && policy !== undefined) {
      throw new AuthorizationFailedException('conflicting_access_policy');
    }
    if (isPublic) return true;
    if (policy === undefined) return true;
    assertAuthorizationPolicy(policy);
    if (context.getType() !== 'http') {
      throw new AuthorizationFailedException('unsupported_transport');
    }

    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    delete request.authorization;

    const session = request.session;
    if (!session?.session || !session.user?.id) {
      throw new UnauthorizedException();
    }

    if (policy.scope === 'platform') {
      if (
        !this.authorization.canPlatform(session.user.role, policy.permissions)
      ) {
        throw new GlobalForbiddenException();
      }
      request.authorization = Object.freeze({ scope: 'platform' });
      return true;
    }

    const organizationId = request.params?.[ORGANIZATION_ID_PARAM];
    if (organizationId === undefined) {
      throw new OrganizationScopeMissingException();
    }
    if (
      typeof organizationId !== 'string' ||
      organizationId.trim() === '' ||
      organizationId !== organizationId.trim()
    ) {
      throw new OrganizationScopeInvalidException();
    }

    const cached = this.membershipCache.get(request);
    const membership =
      cached?.userId === session.user.id &&
      cached.organizationId === organizationId
        ? cached.membership
        : await this.authorization.findMembership(
            session.user.id,
            organizationId,
          );

    if (
      !membership ||
      !this.authorization.canOrganization(membership.role, policy.permissions)
    ) {
      throw new OrganizationForbiddenException();
    }

    const verified = Object.freeze({ ...membership });
    this.membershipCache.set(request, {
      userId: session.user.id,
      organizationId,
      membership: verified,
    });
    request.authorization = Object.freeze({
      scope: 'organization',
      userId: session.user.id,
      organizationId,
      membership: verified,
    });
    return true;
  }
}

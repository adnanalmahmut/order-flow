import type {
  GlobalPermissions,
  OrganizationPermissions,
} from '@repo/authz-policy';
import type { UserSession } from '@thallesp/nestjs-better-auth';
import type { Request } from 'express';
import type { AppAuth } from '../authentication/auth.factory.js';

export type AuthorizationPolicy =
  | {
      scope: 'platform';
      permissions: GlobalPermissions;
    }
  | {
      scope: 'organization';
      permissions: OrganizationPermissions;
    };

export interface OrganizationMembership {
  readonly id: string;
  readonly role: string;
}

/** Verified request-local context, never populated from body/query parameters. */
export type AuthorizationContext =
  | { readonly scope: 'platform' }
  | {
      readonly scope: 'organization';
      readonly userId: string;
      readonly organizationId: string;
      readonly membership: OrganizationMembership;
    };

export type AuthenticatedRequest = Request & {
  session?: UserSession<AppAuth> | null;
  authorization?: AuthorizationContext;
};

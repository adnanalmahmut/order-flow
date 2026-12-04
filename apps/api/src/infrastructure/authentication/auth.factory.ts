import { drizzleAdapter } from '@better-auth/drizzle-adapter/relations-v2';
import type { ConfigType } from '@nestjs/config';
import {
  DEFAULT_GLOBAL_ROLE,
  DEFAULT_ORG_CREATOR_ROLE,
  GLOBAL_ADMIN_ROLES,
} from '@repo/authz-policy';
import { APIError } from 'better-auth/api';
import { eq } from 'drizzle-orm';
import { betterAuth } from 'better-auth';
import { admin, openAPI, organization } from 'better-auth/plugins';
import type { PinoLogger } from 'nestjs-pino';
import type { RedisClientType } from 'redis';

import { authConfig, securityConfig } from '../../config/index.js';
import { globalRoles } from '../authorization/access-control.js';
import {
  globalAccessControl,
  organizationAccessControl,
  organizationRoles,
} from '../authorization/access-control.js';
import type { Database } from '../database/database.types.js';
import * as schema from '../database/schema/index.js';
import type { AuthMailService } from '../mail/auth-mail.service.js';
import { createAuthRateLimitStorage } from './auth-rate-limit.storage.js';
import { protectSuperAdmins } from './super-admin-guard.js';

export const AUTH_CLIENT_IP_HEADER = 'x-orderflow-auth-client-ip';

type AuthConfig = ConfigType<typeof authConfig> &
  Pick<ConfigType<typeof securityConfig>, 'trustedOrigins'>;

/**
 * Only platform users whose global role grants `organization:create` may
 * invoke Better Auth's public organization creation endpoint directly.
 */
export function canCreateOrganization(user: {
  id?: string;
  role?: unknown;
}): boolean {
  const roleValue = typeof user.role === 'string' ? user.role : '';
  const names = roleValue
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);

  if (
    names.length === 0 ||
    names.some((name) => !Object.hasOwn(globalRoles, name))
  ) {
    return false;
  }

  return names.some(
    (name) =>
      globalRoles[name as keyof typeof globalRoles]!.authorize({
        organization: ['create'],
      }).success,
  );
}

export function rejectOwnerChange(roles: string | string[] | null) {
  if (
    [roles]
      .flat()
      .some((role) => role?.split(',').some((name) => name.trim() === 'owner'))
  ) {
    throw new APIError('FORBIDDEN', {
      message: 'Merchant ownership is immutable.',
    });
  }
}

export const createAuth = (
  config: AuthConfig,
  db: Database,
  redis: RedisClientType,
  logger: Pick<PinoLogger, 'debug' | 'info' | 'warn' | 'error'>,
  mail: Pick<
    AuthMailService,
    'sendVerificationEmail' | 'sendPasswordResetEmail'
  >,
) =>
  betterAuth({
    database: drizzleAdapter(db, {
      provider: 'pg',
      transaction: true,
      schema,
    }),

    // Driver errors can embed SQL parameters, session tokens and password hashes.
    // Keep only a fixed event and severity; never forward free-form messages/args.
    logger: {
      log: (level) =>
        logger[level]({ event: 'better_auth' }, 'Better Auth event'),
    },

    databaseHooks: {
      user: {
        delete: {
          before: async (target) => {
            const memberships = await db
              .select({ role: schema.member.role })
              .from(schema.member)
              .where(eq(schema.member.userId, target.id));
            for (const membership of memberships)
              rejectOwnerChange(membership.role);
          },
        },
      },
    },

    hooks: {
      before: protectSuperAdmins(db),
    },

    rateLimit: {
      enabled: config.rateLimitEnabled,
      customStorage: createAuthRateLimitStorage(redis),
    },

    secret: config.secret,
    baseURL: config.baseURL,
    trustedOrigins: config.trustedOrigins,

    emailAndPassword: {
      enabled: true,
      requireEmailVerification: true,
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: (data) => mail.sendPasswordResetEmail(data),
    },

    emailVerification: {
      sendOnSignUp: true,
      sendOnSignIn: true,
      autoSignInAfterVerification: false,
      sendVerificationEmail: (data) => mail.sendVerificationEmail(data),
    },

    user: {
      additionalFields: {
        preferredLocale: {
          type: 'string',
          required: false,
          defaultValue: 'en',
        },
      },
    },

    plugins: [
      admin({
        ac: globalAccessControl,
        roles: globalRoles,
        defaultRole: DEFAULT_GLOBAL_ROLE,
        adminRoles: [...GLOBAL_ADMIN_ROLES],
      }),

      organization({
        ac: organizationAccessControl,
        roles: organizationRoles,
        creatorRole: DEFAULT_ORG_CREATOR_ROLE,
        disableOrganizationDeletion: true,
        organizationHooks: {
          beforeCreateOrganization: async () => {
            throw new APIError('FORBIDDEN', {
              message: 'Merchant approval is required.',
            });
          },
          beforeAddMember: async ({ member }) => rejectOwnerChange(member.role),
          beforeRemoveMember: async ({ member }) =>
            rejectOwnerChange(member.role),
          beforeUpdateMemberRole: async ({ member, newRole }) => {
            rejectOwnerChange(member.role);
            rejectOwnerChange(newRole);
          },
          beforeCreateInvitation: async ({ invitation }) =>
            rejectOwnerChange(invitation.role),
          beforeAcceptInvitation: async ({ invitation }) =>
            rejectOwnerChange(invitation.role),
        },
        allowUserToCreateOrganization: (user) => canCreateOrganization(user),
      }),

      openAPI({
        disableDefaultReference: true,
      }),
    ],

    advanced: {
      ipAddress: { ipAddressHeaders: [AUTH_CLIENT_IP_HEADER] },
      // The session name carries its prefix; enforce Secure on every cookie via attributes.
      useSecureCookies: false,
      defaultCookieAttributes: { secure: true },
      crossSubDomainCookies: {
        enabled: false,
      },
      cookies: {
        session_token: {
          name: config.cookies.sessionTokenName,
          attributes: {
            httpOnly: true,
            secure: true,
            sameSite: 'lax',
            path: '/',
          },
        },
      },
      database: {
        joins: true,
      },

      disableOriginCheck: false,
      disableCSRFCheck: false,
    },
  });

export type AppAuth = ReturnType<typeof createAuth>;

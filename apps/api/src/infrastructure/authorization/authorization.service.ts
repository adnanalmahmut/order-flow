import { Injectable } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import {
  globalStatements,
  organizationStatements,
  type GlobalPermissions,
  type OrganizationPermissions,
  type Statement,
} from '@repo/authz-policy';
import type { Role } from 'better-auth/plugins/access';
import { and, eq } from 'drizzle-orm';

import type { Database } from '../database/database.types.js';
import { member } from '../database/schema/auth.schema.js';
import { globalRoles, organizationRoles } from './access-control.js';
import type {
  AuthorizationPolicy,
  OrganizationMembership,
} from './authorization.types.js';
import { AuthorizationFailedException } from './exceptions/authorization-failed.exception.js';

@Injectable()
export class AuthorizationService {
  constructor(@InjectDrizzle() private readonly db: Database) {}

  canPlatform(
    role: string | null | undefined,
    permissions: GlobalPermissions,
  ): boolean {
    return this.evaluate(role, permissions, globalRoles, globalStatements);
  }

  async findMembership(
    userId: string,
    organizationId: string,
  ): Promise<OrganizationMembership | null> {
    try {
      const [membership] = await this.db
        .select({ id: member.id, role: member.role })
        .from(member)
        .where(
          and(
            eq(member.userId, userId),
            eq(member.organizationId, organizationId),
          ),
        )
        .limit(1);
      return membership ?? null;
    } catch {
      throw new AuthorizationFailedException('membership_lookup_failed');
    }
  }

  canOrganization(role: string, permissions: OrganizationPermissions): boolean {
    return this.evaluate(
      role,
      permissions,
      organizationRoles,
      organizationStatements,
    );
  }

  private evaluate(
    roleValue: string | null | undefined,
    permissions: GlobalPermissions | OrganizationPermissions,
    registry: Record<string, Role>,
    statements: Statement,
  ): boolean {
    const payload = normalizePermissions(permissions, statements);
    const names =
      typeof roleValue === 'string'
        ? roleValue.split(',').map((name) => name.trim())
        : [];

    if (
      names.length === 0 ||
      names.some((name) => !Object.hasOwn(registry, name))
    ) {
      throw new AuthorizationFailedException('unknown_role');
    }

    try {
      return Object.entries(payload).every(([resource, actions]) =>
        actions.every((action) =>
          names.some(
            (name) =>
              registry[name]!.authorize({ [resource]: [action] }).success,
          ),
        ),
      );
    } catch {
      throw new AuthorizationFailedException('permission_evaluation_failed');
    }
  }
}

export function assertAuthorizationPolicy(
  value: unknown,
): asserts value is AuthorizationPolicy {
  if (
    !isRecord(value) ||
    (value.scope !== 'platform' && value.scope !== 'organization') ||
    Object.keys(value).some((key) => key !== 'scope' && key !== 'permissions')
  ) {
    throw new AuthorizationFailedException('invalid_policy');
  }
  normalizePermissions(
    value.permissions,
    value.scope === 'platform' ? globalStatements : organizationStatements,
  );
}

function normalizePermissions(
  value: unknown,
  statements: Statement,
): Record<string, string[]> {
  if (!isRecord(value)) {
    throw new AuthorizationFailedException('invalid_policy');
  }
  const entries: [string, string[]][] = [];
  for (const [resource, actions] of Object.entries(value)) {
    if (!Object.hasOwn(statements, resource)) {
      throw new AuthorizationFailedException('invalid_policy');
    }
    if (actions === undefined) continue;
    if (
      !Array.isArray(actions) ||
      actions.length === 0 ||
      !actions.every(
        (action: unknown) =>
          typeof action === 'string' && statements[resource]!.includes(action),
      )
    ) {
      throw new AuthorizationFailedException('invalid_policy');
    }
    entries.push([resource, [...actions]]);
  }
  if (entries.length === 0) {
    throw new AuthorizationFailedException('invalid_policy');
  }
  return Object.fromEntries(entries);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

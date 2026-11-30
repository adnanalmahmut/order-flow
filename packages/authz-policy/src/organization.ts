import type {
  PermissionsOf,
  ResourceOf,
  RoleDefinition,
} from './statements.js';

/**
 * Organization (tenant) permission statements.
 * Minimal baseline for tenant settings, members, and invitations.
 */
export const organizationStatements = {
  organization: ['update'],
  member: ['create', 'update', 'delete', 'read'],
  invitation: ['create', 'cancel', 'read'],
} as const;

export type OrganizationStatements = typeof organizationStatements;
export type OrganizationResource = ResourceOf<OrganizationStatements>;
export type OrganizationPermissions = PermissionsOf<OrganizationStatements>;

/**
 * Standard tenant-level roles.
 */
export const ORGANIZATION_ROLES = {
  OWNER: 'owner',
  ADMIN: 'admin',
  MEMBER: 'member',
} as const;

export type OrganizationRole =
  (typeof ORGANIZATION_ROLES)[keyof typeof ORGANIZATION_ROLES];

/**
 * Baseline tenant role-to-permission mappings.
 */
export const organizationRoleDefinitions: Record<
  OrganizationRole,
  RoleDefinition<OrganizationStatements>
> = {
  owner: {
    name: 'Owner',
    description:
      'Full authority over organization configuration and lifecycle.',
    permissions: {
      organization: ['update'],
      member: ['create', 'update', 'delete', 'read'],
      invitation: ['create', 'cancel', 'read'],
    },
  },
  admin: {
    name: 'Admin',
    description:
      'Manages members and organization settings without destructive lifecycle control.',
    permissions: {
      organization: ['update'],
      member: ['create', 'update', 'delete', 'read'],
      invitation: ['create', 'cancel', 'read'],
    },
  },
  member: {
    name: 'Member',
    description:
      'Standard tenant collaborator with read-only directory access.',
    permissions: {
      member: ['read'],
    },
  },
};

export const DEFAULT_ORG_CREATOR_ROLE = ORGANIZATION_ROLES.OWNER;

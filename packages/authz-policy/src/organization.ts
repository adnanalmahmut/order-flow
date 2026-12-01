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
  inventory: ['read', 'adjust'],
  order: ['read'],
  product: ['read', 'manage'],
  store: ['read', 'update', 'publish'],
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
      inventory: ['read', 'adjust'],
      order: ['read'],
      product: ['read', 'manage'],
      store: ['read', 'update', 'publish'],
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
      inventory: ['read', 'adjust'],
      order: ['read'],
      product: ['read', 'manage'],
      store: ['read', 'update'],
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
      inventory: ['read'],
      order: ['read'],
      product: ['read'],
      store: ['read'],
      member: ['read'],
    },
  },
};

export const DEFAULT_ORG_CREATOR_ROLE = ORGANIZATION_ROLES.OWNER;

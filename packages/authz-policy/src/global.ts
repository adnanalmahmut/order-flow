import type {
  PermissionsOf,
  ResourceOf,
  RoleDefinition,
} from './statements.js';

/**
 * Global permission statements.
 * Minimal baseline covering user governance, sessions, and organizations.
 */
export const globalStatements = {
  category: ['manage'],
  checkout: ['list', 'read'],
  payment: ['list', 'read', 'reconcile'],
  store: ['inspect', 'suspend', 'reactivate'],
  merchantApplication: ['list', 'read', 'approve', 'reject'],
  user: [
    'create',
    'list',
    'get',
    'update',
    'delete',
    'set-role',
    'ban',
    'impersonate',
  ],
  session: ['list', 'revoke'],
  organization: ['create', 'list', 'read', 'update'],
} as const;

export type GlobalStatements = typeof globalStatements;
export type GlobalResource = ResourceOf<GlobalStatements>;
export type GlobalPermissions = PermissionsOf<GlobalStatements>;

/**
 * Standard platform global roles.
 */
export const GLOBAL_ROLES = {
  SUPER_ADMIN: 'super_admin',
  ADMIN: 'admin',
  USER: 'user',
} as const;

export type GlobalRole = (typeof GLOBAL_ROLES)[keyof typeof GLOBAL_ROLES];

/**
 * Baseline role-to-permission mappings.
 */
export const globalRoleDefinitions: Record<
  GlobalRole,
  RoleDefinition<GlobalStatements>
> = {
  super_admin: {
    name: 'Super Admin',
    description: 'Full administrative access across all platform resources.',
    permissions: {
      user: [
        'create',
        'list',
        'get',
        'update',
        'delete',
        'set-role',
        'ban',
        'impersonate',
      ],
      session: ['list', 'revoke'],
      category: ['manage'],
      checkout: ['list', 'read'],
      payment: ['list', 'read', 'reconcile'],
      store: ['inspect', 'suspend', 'reactivate'],
      merchantApplication: ['list', 'read', 'approve', 'reject'],
      organization: ['create', 'list', 'read', 'update'],
    },
  },
  admin: {
    name: 'Admin',
    description: 'Day-to-day administration without destructive root actions.',
    permissions: {
      user: ['create', 'list', 'get', 'update', 'ban'],
      session: ['list', 'revoke'],
      category: ['manage'],
      checkout: ['list', 'read'],
      payment: ['list', 'read', 'reconcile'],
      store: ['inspect', 'suspend', 'reactivate'],
      merchantApplication: ['list', 'read', 'approve', 'reject'],
      organization: ['create', 'list', 'read', 'update'],
    },
  },
  user: {
    name: 'User',
    description: 'Standard authenticated user with no elevated access.',
    permissions: {},
  },
};

export const DEFAULT_GLOBAL_ROLE = GLOBAL_ROLES.USER;
export const GLOBAL_ADMIN_ROLES = [
  GLOBAL_ROLES.SUPER_ADMIN,
  GLOBAL_ROLES.ADMIN,
] as const;

export const AUTHORIZATION_POLICY_KEY = Symbol('AUTHORIZATION_POLICY');

export const ORGANIZATION_ID_PARAM = 'organizationId';

/**
 * Metadata key mirrored from `@thallesp/nestjs-better-auth`'s `@AllowAnonymous()`
 * so public routes skip both authentication and authorization.
 */
export const ALLOW_ANONYMOUS_METADATA_KEY = 'PUBLIC';

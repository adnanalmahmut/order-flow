import { applyDecorators, SetMetadata, UseGuards } from '@nestjs/common';
import { ApiCookieAuth, ApiExtension } from '@nestjs/swagger';
import type { GlobalResource, OrganizationResource } from '@repo/authz-policy';
import { ApiProblemResponses } from '../../openapi/problem-responses.js';
import { AUTHORIZATION_POLICY_KEY } from './authorization.constants.js';
import { AuthorizationGuard } from './authorization.guard.js';
import { assertAuthorizationPolicy } from './authorization.service.js';
import type { AuthorizationPolicy } from './authorization.types.js';

type ExactPolicy<P extends AuthorizationPolicy> = P &
  Record<Exclude<keyof P, keyof AuthorizationPolicy>, never> & {
    permissions: Record<
      Exclude<
        keyof P['permissions'],
        P extends { scope: 'platform' } ? GlobalResource : OrganizationResource
      >,
      never
    >;
  };

export function Authorize<const P extends AuthorizationPolicy>(
  policy: ExactPolicy<P>,
) {
  assertAuthorizationPolicy(policy);
  const snapshot = structuredClone(policy);
  for (const actions of Object.values(snapshot.permissions)) {
    if (actions !== undefined) Object.freeze(actions);
  }
  Object.freeze(snapshot.permissions);
  Object.freeze(snapshot);

  return applyDecorators(
    SetMetadata(AUTHORIZATION_POLICY_KEY, snapshot),
    UseGuards(AuthorizationGuard),
    ApiCookieAuth(),
    ApiExtension('x-authorization', snapshot),
    ApiProblemResponses(
      snapshot.scope === 'organization'
        ? {
            400: 'Missing or invalid organization scope',
            401: 'Authentication required',
            403: 'Forbidden',
          }
        : {
            401: 'Authentication required',
            403: 'Forbidden',
          },
    ),
  );
}

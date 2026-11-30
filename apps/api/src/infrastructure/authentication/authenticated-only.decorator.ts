import { applyDecorators, SetMetadata } from '@nestjs/common';
import { ApiCookieAuth } from '@nestjs/swagger';
import { ApiProblemResponses } from '../../openapi/problem-responses.js';

/** Explicitly opts into the global AuthGuard's session-only protection. */
export const AuthenticatedOnly = () =>
  applyDecorators(
    SetMetadata('AUTHENTICATED_ONLY', true),
    ApiCookieAuth(),
    ApiProblemResponses({ 401: 'Authentication required' }),
  );

import { HttpStatus } from '@nestjs/common';
import { ApiException } from '../../../common/exceptions/api.exception.js';

/** Raised when an organization-scoped route has no `:organizationId` param. */
export class OrganizationScopeMissingException extends ApiException {
  constructor() {
    super(
      {
        statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
        error: 'Internal Server Error',
        message: 'Organization scope is not configured for this route',
        code: 'ORGANIZATION_SCOPE_MISSING',
      },
      {
        event: 'authorization_failed',
        code: 'ORGANIZATION_SCOPE_MISSING',
        reason: 'missing_organization_scope',
        message: 'Authorization failed',
      },
    );
  }
}

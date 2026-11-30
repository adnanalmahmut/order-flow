import { HttpStatus } from '@nestjs/common';
import { ApiException } from '../../../common/exceptions/api.exception.js';

/**
 * Raised both when the caller is not a member and when the member role is
 * insufficient so responses do not leak tenant membership.
 */
export class OrganizationForbiddenException extends ApiException {
  constructor() {
    super({
      statusCode: HttpStatus.FORBIDDEN,
      error: 'Forbidden',
      message: 'Insufficient permissions in this organization',
      code: 'ORGANIZATION_FORBIDDEN',
    });
  }
}

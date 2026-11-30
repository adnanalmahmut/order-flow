import { HttpStatus } from '@nestjs/common';
import { ApiException } from '../../../common/exceptions/api.exception.js';

export class OrganizationScopeInvalidException extends ApiException {
  constructor() {
    super({
      statusCode: HttpStatus.BAD_REQUEST,
      error: 'Bad Request',
      message:
        'Route parameter :organizationId must be a non-empty string without surrounding whitespace',
      code: 'ORGANIZATION_SCOPE_INVALID',
    });
  }
}

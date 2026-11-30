import { HttpStatus } from '@nestjs/common';
import { ApiException } from '../../../common/exceptions/api.exception.js';

export class GlobalForbiddenException extends ApiException {
  constructor() {
    super({
      statusCode: HttpStatus.FORBIDDEN,
      error: 'Forbidden',
      message: 'Insufficient platform permissions',
      code: 'GLOBAL_FORBIDDEN',
    });
  }
}

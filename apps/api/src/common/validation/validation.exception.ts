import { HttpStatus } from '@nestjs/common';

import { ApiException } from '../exceptions/api.exception.js';

import type {
  ValidationExceptionPayload,
  ValidationFieldError,
} from './validation-error.js';

export class ValidationException extends ApiException<ValidationExceptionPayload> {
  constructor(errors: ValidationFieldError[]) {
    super({
      statusCode: HttpStatus.BAD_REQUEST,
      error: 'Bad Request',
      message: 'Validation failed',
      code: 'VALIDATION_ERROR',
      errors,
    });
  }
}

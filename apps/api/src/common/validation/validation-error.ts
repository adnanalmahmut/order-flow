import type { ApiExceptionPayload } from '../exceptions/api-error.js';

export const VALIDATION_ERROR_CODES = {
  INVALID_TYPE: 'invalid_type',
  INVALID_EMAIL: 'invalid_email',
  INVALID_UUID: 'invalid_uuid',
  INVALID_URL: 'invalid_url',
  TOO_SMALL: 'too_small',
  TOO_BIG: 'too_big',
  INVALID_VALUE: 'invalid_value',
  UNKNOWN_FIELD: 'unknown_field',
  VALIDATION_ERROR: 'validation_error',
} as const;

export type ValidationFieldErrorCode =
  (typeof VALIDATION_ERROR_CODES)[keyof typeof VALIDATION_ERROR_CODES];

export interface ValidationFieldError {
  path: string;
  code: ValidationFieldErrorCode;
  message: string;
}

export interface ValidationExceptionPayload extends ApiExceptionPayload {
  statusCode: 400;
  code: 'VALIDATION_ERROR';
  errors: ValidationFieldError[];
}

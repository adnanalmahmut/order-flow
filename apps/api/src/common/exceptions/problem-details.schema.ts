import { z } from 'zod';

import { VALIDATION_ERROR_CODES } from '../validation/validation-error.js';
import type { ValidationFieldError } from '../validation/validation-error.js';
import type { ApiErrorResponse } from './api-error.js';

export const ValidationFieldErrorSchema = z
  .object({
    path: z.string().meta({ example: 'email' }),
    code: z.enum(VALIDATION_ERROR_CODES),
    message: z.string().meta({ example: 'Invalid email address format' }),
  })
  .meta({ id: 'ValidationFieldError' });

/**
 * RFC 9457 Problem Details + application extensions.
 * Served with `Content-Type: application/problem+json`.
 */
export const ProblemDetailsSchema = z
  .object({
    type: z.string().meta({
      description: 'URI identifying the problem type, or "about:blank".',
      example: 'http://localhost:4000/api/v1/problems/validation-error',
    }),
    title: z.string().meta({ example: 'Validation Error' }),
    status: z.number().int().meta({ example: 400 }),
    detail: z.string().meta({ example: 'Validation failed' }),
    instance: z.string().optional().meta({ example: '/api/v1/orders' }),

    code: z.string().meta({
      description: 'Stable machine-readable error code.',
      example: 'VALIDATION_ERROR',
    }),
    requestId: z.string().meta({
      description: 'Correlates the response with server logs (x-request-id).',
    }),
    errors: z.array(ValidationFieldErrorSchema).optional(),
  })
  .meta({ id: 'ProblemDetails' });

export type ProblemDetails = z.infer<typeof ProblemDetailsSchema>;

type AssertTrue<T extends true> = T;

export type ProblemDetailsMatchesRuntime = AssertTrue<
  ApiErrorResponse<ValidationFieldError> extends ProblemDetails
    ? ProblemDetails extends ApiErrorResponse<ValidationFieldError>
      ? true
      : false
    : false
>;

import { applyDecorators } from '@nestjs/common';
import {
  ApiResponse,
  getSchemaPath,
  type ApiResponseOptions,
} from '@nestjs/swagger';

export const PROBLEM_JSON_MEDIA_TYPE = 'application/problem+json';
export const PROBLEM_DETAILS_SCHEMA_NAME = 'ProblemDetails';

/**
 * Builds an OpenAPI response referencing RFC 9457 ProblemDetails
 * with `application/problem+json`.
 */
export function problemResponse(
  status: number,
  description: string,
): ApiResponseOptions {
  return {
    status,
    description,
    content: {
      [PROBLEM_JSON_MEDIA_TYPE]: {
        schema: { $ref: getSchemaPath(PROBLEM_DETAILS_SCHEMA_NAME) },
      },
    },
  };
}

/** Documents RFC 9457 ProblemDetails responses for a route or controller. */
export function ApiProblemResponses(
  responses: Readonly<Record<number, string>>,
): MethodDecorator & ClassDecorator {
  return applyDecorators(
    ...Object.entries(responses).map(([status, description]) =>
      ApiResponse(problemResponse(Number(status), description)),
    ),
  );
}

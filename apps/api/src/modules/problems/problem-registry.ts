export interface ProblemDoc {
  slug: string;
  title: string;
  status: number;
  description: string;
  possibleCauses: string[];
  howToFix: string[];
  exampleResponse: Record<string, unknown>;
}

export const KNOWN_PROBLEMS: Record<string, ProblemDoc> = {
  'validation-error': {
    slug: 'validation-error',
    title: 'Validation Error',
    status: 400,
    description:
      'The incoming request payload failed validation against the schema constraints.',
    possibleCauses: [
      'Missing required fields in the request body.',
      'Invalid field format (for example, malformed email or UUID).',
      'Value violates length, numeric, or strict-object constraints.',
    ],
    howToFix: [
      'Inspect the "errors" array in the response to identify invalid fields.',
      'Ensure data types and formats match the API contract.',
    ],
    exampleResponse: {
      type: 'https://api.example.com/api/v1/problems/validation-error',
      title: 'Validation Error',
      status: 400,
      detail: 'Validation failed',
      code: 'VALIDATION_ERROR',
      requestId: 'f7c8b21a-3e4b-4b21-9a7c-123456789abc',
      errors: [
        {
          path: 'email',
          code: 'invalid_email',
          message: 'Invalid email address format',
        },
      ],
    },
  },
  'not-found': {
    slug: 'not-found',
    title: 'Resource Not Found',
    status: 404,
    description: 'The requested resource could not be found on the server.',
    possibleCauses: [
      'The resource ID passed in the URL does not exist.',
      'The resource was previously deleted.',
      'Typo in the endpoint path.',
    ],
    howToFix: [
      'Verify that the resource ID is correct.',
      'Check that the resource has not been removed.',
    ],
    exampleResponse: {
      type: 'https://api.example.com/api/v1/problems/not-found',
      title: 'Not Found',
      status: 404,
      detail: 'Resource was not found',
      code: 'NOT_FOUND',
      requestId: 'b4a8c1e2-5f3d-4c12-8e9a-987654321def',
    },
  },
  conflict: {
    slug: 'conflict',
    title: 'Conflict',
    status: 409,
    description:
      'The request could not be completed because it conflicts with the current state of the resource.',
    possibleCauses: [
      'An existing record already uses the provided unique field.',
      'Concurrent update conflict.',
    ],
    howToFix: [
      'Use a different unique identifier or value.',
      'Fetch the latest version of the resource before retrying.',
    ],
    exampleResponse: {
      type: 'https://api.example.com/api/v1/problems/conflict',
      title: 'Conflict',
      status: 409,
      detail: 'Resource already exists',
      code: 'CONFLICT',
      requestId: 'c1d2e3f4-5a6b-7c8d-9e0f-112233445566',
    },
  },
  'too-many-requests': {
    slug: 'too-many-requests',
    title: 'Too Many Requests',
    status: 429,
    description:
      'The client sent too many requests in a given amount of time and exceeded rate limits.',
    possibleCauses: [
      'Exceeded the maximum requests allowed by the throttling policy.',
      'Rapid bursts of requests.',
    ],
    howToFix: [
      'Wait until the rate-limit window resets.',
      'Implement exponential backoff with jitter.',
    ],
    exampleResponse: {
      type: 'https://api.example.com/api/v1/problems/too-many-requests',
      title: 'Too Many Requests',
      status: 429,
      detail: 'Throttler limit exceeded',
      code: 'TOO_MANY_REQUESTS',
      requestId: 'd9e8f7a6-b5c4-3d2e-1f0a-aabbccddeeff',
    },
  },
  unauthorized: {
    slug: 'unauthorized',
    title: 'Unauthorized',
    status: 401,
    description:
      'Authentication is required or the provided credentials are invalid.',
    possibleCauses: [
      'Missing or expired session cookie or token.',
      'Invalid credentials.',
    ],
    howToFix: [
      'Authenticate to obtain a valid session.',
      'Include valid authentication credentials with the request.',
    ],
    exampleResponse: {
      type: 'https://api.example.com/api/v1/problems/unauthorized',
      title: 'Unauthorized',
      status: 401,
      detail: 'Authentication required',
      code: 'UNAUTHORIZED',
      requestId: 'e1f2a3b4-c5d6-e7f8-a9b0-123412341234',
    },
  },
  'authorization-failed': {
    slug: 'authorization-failed',
    title: 'Authorization Failed',
    status: 403,
    description:
      'The authenticated user lacks sufficient permissions or tenant scope.',
    possibleCauses: [
      'User role lacks the required permission.',
      'Resource belongs to a different organization or tenant.',
    ],
    howToFix: [
      'Request the required role or permission from an administrator.',
      'Ensure the active organization scope is set correctly.',
    ],
    exampleResponse: {
      type: 'https://api.example.com/api/v1/problems/authorization-failed',
      title: 'Forbidden',
      status: 403,
      detail: 'You do not have permission to access this resource',
      code: 'AUTHORIZATION_FAILED',
      requestId: 'f0e1d2c3-b4a5-9f8e-7d6c-554433221100',
    },
  },
  'internal-server-error': {
    slug: 'internal-server-error',
    title: 'Internal Server Error',
    status: 500,
    description: 'An unexpected condition prevented fulfilling the request.',
    possibleCauses: [
      'Unhandled application exception.',
      'Database or downstream service failure.',
    ],
    howToFix: [
      'Provide the "requestId" to support for log correlation.',
      'Retry with exponential backoff if transient.',
    ],
    exampleResponse: {
      type: 'https://api.example.com/api/v1/problems/internal-server-error',
      title: 'Internal Server Error',
      status: 500,
      detail: 'Internal server error',
      code: 'INTERNAL_SERVER_ERROR',
      requestId: 'a1b2c3d4-e5f6-7a8b-9c0d-998877665544',
    },
  },
};

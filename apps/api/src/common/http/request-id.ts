import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

export const REQUEST_ID_HEADER = 'x-request-id';

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

type RequestWithId = IncomingMessage & {
  id?: string | number;
};

/**
 * Returns an existing request ID when available,
 * otherwise generates a new UUID.
 *
 * Priority:
 * 1. Existing req.id
 * 2. x-request-id header
 * 3. Generated UUID
 */
export function resolveRequestId(
  request: IncomingMessage,
  response: ServerResponse,
): string {
  const requestWithId = request as RequestWithId;

  const currentRequestId =
    requestWithId.id !== undefined ? String(requestWithId.id) : undefined;

  const headerValue = request.headers[REQUEST_ID_HEADER];

  const incomingRequestId = Array.isArray(headerValue)
    ? headerValue[0]
    : headerValue;

  const requestId = isValidRequestId(currentRequestId)
    ? currentRequestId
    : isValidRequestId(incomingRequestId)
      ? incomingRequestId
      : randomUUID();

  requestWithId.id = requestId;

  response.setHeader(REQUEST_ID_HEADER, requestId);

  return requestId;
}

/**
 * Reads the request ID already assigned to the request without generating a new one.
 */
export function getRequestId(request: IncomingMessage): string {
  const requestWithId = request as RequestWithId;

  if (
    requestWithId.id !== undefined &&
    isValidRequestId(String(requestWithId.id))
  ) {
    return String(requestWithId.id);
  }

  const headerValue = request.headers[REQUEST_ID_HEADER];

  const incomingRequestId = Array.isArray(headerValue)
    ? headerValue[0]
    : headerValue;

  if (isValidRequestId(incomingRequestId)) {
    return incomingRequestId;
  }

  return 'unknown';
}

function isValidRequestId(value: unknown): value is string {
  return typeof value === 'string' && REQUEST_ID_PATTERN.test(value);
}

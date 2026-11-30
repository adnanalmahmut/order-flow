/**
 * Internal payload stored inside application exceptions.
 */
export interface ApiExceptionPayload {
  statusCode: number;
  error: string;
  message: string;
  code: string;
}

/**
 * Developer-owned logging metadata, kept outside the HTTP response payload.
 */
export interface ApiExceptionLogContext {
  readonly event: string;
  readonly code: string;
  readonly reason: string;
  readonly message: string;
}

/**
 * RFC 9457 HTTP response + application extensions.
 */
export interface ApiErrorResponse<TError = unknown> {
  // RFC 9457
  type: string;
  title: string;
  status: number;
  detail: string;
  instance?: string;

  // Application extensions
  code: string;
  requestId: string;
  errors?: TError[];
}

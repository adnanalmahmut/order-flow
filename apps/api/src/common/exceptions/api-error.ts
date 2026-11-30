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

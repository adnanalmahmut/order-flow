/** A field-level validation error from an RFC 9457 `VALIDATION_ERROR`. */
export interface ApiFieldError {
  path: string;
  code: string;
  message: string;
}

/**
 * One error model for every failed API call. Business routes answer with RFC
 * 9457 problem documents; Better Auth answers with `{ code, message }`;
 * transport failures have no response at all.
 */
export class ApiProblem extends Error {
  override readonly name = 'ApiProblem';

  constructor(
    readonly status: number,
    readonly code: string,
    readonly detail: string,
    readonly source: 'api' | 'auth' | 'network',
    readonly requestId?: string,
    readonly errors: readonly ApiFieldError[] = [],
  ) {
    super(detail);
  }

  get isServerError(): boolean {
    return this.status >= 500 || this.source === 'network';
  }
}

const NETWORK_CODE = 'NETWORK_ERROR';

function text(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.length > 0 ? value : fallback;
}

function fieldErrors(value: unknown): ApiFieldError[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null) return [];
    const { path, code, message } = entry as Record<string, unknown>;
    return typeof path === 'string' && typeof message === 'string'
      ? [{ path, code: text(code, 'validation_error'), message }]
      : [];
  });
}

/** Builds an ApiProblem from a non-2xx response; never throws. */
export async function problemFromResponse(
  response: Response,
): Promise<ApiProblem> {
  const requestId = response.headers.get('x-request-id') ?? undefined;
  const type = response.headers.get('content-type') ?? '';
  let body: Record<string, unknown> = {};
  if (type.includes('json')) {
    try {
      const parsed: unknown = await response.json();
      if (typeof parsed === 'object' && parsed !== null)
        body = parsed as Record<string, unknown>;
    } catch {
      body = {};
    }
  }
  // Server text is never shown for 5xx responses.
  const fallback =
    response.status >= 500
      ? 'The service is temporarily unavailable.'
      : response.statusText || 'Request failed.';
  if (type.includes('application/problem+json')) {
    return new ApiProblem(
      response.status,
      text(body.code, `HTTP_${response.status}`),
      response.status >= 500 ? fallback : text(body.detail, fallback),
      'api',
      text(body.requestId, requestId ?? '') || undefined,
      fieldErrors(body.errors),
    );
  }
  return new ApiProblem(
    response.status,
    text(body.code, `HTTP_${response.status}`),
    response.status >= 500 ? fallback : text(body.message, fallback),
    'auth',
    requestId,
  );
}

export function networkProblem(): ApiProblem {
  return new ApiProblem(
    0,
    NETWORK_CODE,
    'Could not reach the server. Check your connection and try again.',
    'network',
  );
}

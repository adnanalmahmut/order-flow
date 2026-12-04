import { ApiProblem, networkProblem, problemFromResponse } from './problem';

/**
 * Transport for every generated operation. In the browser requests stay on
 * the application's own origin (`/api/...`, proxied to the API). On the server
 * the caller passes the forwarded credentials from `@repo/api-client/server`.
 */
export async function apiFetch<T>(
  url: string,
  init: RequestInit = {},
): Promise<T> {
  const headers = new Headers(init.headers);
  if (!headers.has('accept')) headers.set('accept', 'application/json');
  if (init.body !== undefined && !headers.has('content-type'))
    headers.set('content-type', 'application/json');

  let response: Response;
  try {
    response = await fetch(resolve(url), {
      ...init,
      headers,
      credentials: 'same-origin',
      cache: 'no-store',
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError')
      throw error;
    throw networkProblem();
  }
  if (!response.ok) throw await problemFromResponse(response);
  if (response.status === 204) return undefined as T;
  const type = response.headers.get('content-type') ?? '';
  return (
    type.includes('json') ? await response.json() : await response.text()
  ) as T;
}

function resolve(url: string): string {
  if (typeof window !== 'undefined') return url;
  const origin = process.env.API_ORIGIN;
  if (!origin)
    throw new Error('API_ORIGIN must be set for server-side API calls.');
  return new URL(url, origin).toString();
}

export { ApiProblem };

/** Generated hooks report errors as ApiProblem, whatever the OpenAPI error schema. */
export type ErrorType<_Error> = ApiProblem;
export type BodyType<Body> = Body;

import 'server-only';

import { isIP } from 'node:net';
import { timingSafeEqual } from 'node:crypto';

/**
 * Same-origin pass-through from a frontend host to the OrderFlow API.
 *
 * Browsers only ever talk to their own application origin, so the API's
 * host-only `__Host-` session cookie is set for that host, CORS is unused and
 * both CSRF layers (Fetch Metadata and Better Auth's origin check) see the
 * application's own trusted origin. Nothing is translated: method, path,
 * body, cookies and every `Set-Cookie` pass through unchanged.
 */
export interface ApiProxyOptions {
  /** Server-to-server API origin, for example http://localhost:4000. */
  apiOrigin: string;
  /**
   * Shared secret sent by the edge proxy. `X-Forwarded-For` is forwarded only
   * when it matches; otherwise the API attributes requests to this server.
   */
  edgeToken?: string;
  /** Upper bound for one upstream request. */
  timeoutMs?: number;
}

const HOP_BY_HOP = [
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
];
// Never let a client choose these; the proxy sets the client address itself.
const UNTRUSTED = [
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
  'x-real-ip',
  'x-orderflow-edge-token',
  'x-orderflow-auth-client-ip',
];
const DROP_REQUEST = new Set([...HOP_BY_HOP, ...UNTRUSTED]);
// fetch() already decoded the body, so the encoding and length no longer apply.
const DROP_RESPONSE = new Set([
  ...HOP_BY_HOP,
  'content-encoding',
  'set-cookie',
]);
// Server-to-server endpoints are never reachable through a browser origin.
const BLOCKED = /^\/api\/webhooks(\/|$)/;

function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * The client address recorded by the trusted edge, or null. Caddy discards
 * client-supplied forwarding headers and writes the peer address itself.
 */
export function trustedClientIp(
  headers: Headers,
  edgeToken: string | undefined,
): string | null {
  const token = headers.get('x-orderflow-edge-token');
  if (!edgeToken || !token || !sameSecret(token, edgeToken)) return null;
  const address =
    headers.get('x-forwarded-for')?.split(',').at(-1)?.trim() ?? '';
  return isIP(address) ? address : null;
}

// Better Auth includes the session token in some JSON responses (get-session,
// sign-in, list-sessions). Browsers authenticate with the HttpOnly cookie and
// never need it; exposing it to scripts would undo HttpOnly.
const AUTH_PATH = /^\/api\/auth(\/|$)/;

export function redactTokens(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactTokens);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => key !== 'token')
      .map(([key, entry]) => [key, redactTokens(entry)]),
  );
}

function problem(status: number, title: string, code: string): Response {
  return Response.json(
    { type: 'about:blank', title, status, detail: title, code },
    {
      status,
      headers: {
        'content-type': 'application/problem+json',
        'cache-control': 'no-store',
      },
    },
  );
}

export function createApiProxy({
  apiOrigin,
  edgeToken,
  timeoutMs = 30_000,
}: ApiProxyOptions) {
  const origin = new URL(apiOrigin);

  return async function proxy(request: Request): Promise<Response> {
    const incoming = new URL(request.url);
    if (
      !incoming.pathname.startsWith('/api/') ||
      BLOCKED.test(incoming.pathname)
    ) {
      return problem(404, 'Not Found', 'NOT_FOUND');
    }
    const target = new URL(incoming.pathname + incoming.search, origin);

    const headers = new Headers();
    request.headers.forEach((value, name) => {
      if (!DROP_REQUEST.has(name)) headers.set(name, value);
    });
    const clientIp = trustedClientIp(request.headers, edgeToken);
    if (clientIp) headers.set('x-forwarded-for', clientIp);

    const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
    let upstream: Response;
    try {
      upstream = await fetch(target, {
        method: request.method,
        headers,
        body: hasBody ? request.body : undefined,
        redirect: 'manual',
        cache: 'no-store',
        signal: AbortSignal.any([
          request.signal,
          AbortSignal.timeout(timeoutMs),
        ]),
        // Required by Node.js to stream a request body.
        ...(hasBody ? { duplex: 'half' } : {}),
      } as RequestInit);
    } catch {
      return problem(
        502,
        'The service is temporarily unavailable.',
        'UPSTREAM_UNAVAILABLE',
      );
    }

    const responseHeaders = new Headers();
    upstream.headers.forEach((value, name) => {
      if (!DROP_RESPONSE.has(name)) responseHeaders.set(name, value);
    });
    // Each cookie stays a separate header (sign-in can set several).
    for (const cookie of upstream.headers.getSetCookie())
      responseHeaders.append('set-cookie', cookie);
    // Personal and tenant data must never be stored by shared caches.
    if (!responseHeaders.has('cache-control'))
      responseHeaders.set('cache-control', 'private, no-store');
    responseHeaders.set(
      'vary',
      [responseHeaders.get('vary'), 'Cookie'].filter(Boolean).join(', '),
    );

    const isAuthJson =
      AUTH_PATH.test(incoming.pathname) &&
      (upstream.headers.get('content-type') ?? '').includes('application/json');
    if (isAuthJson) {
      const text = await upstream.text();
      let body = text;
      try {
        body = JSON.stringify(redactTokens(JSON.parse(text)));
      } catch {
        // Not JSON after all; pass it through unchanged.
      }
      return new Response(body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: responseHeaders,
      });
    }

    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: responseHeaders,
    });
  };
}

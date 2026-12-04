import { NextResponse, type NextRequest } from 'next/server';

export interface SecurityHeaderOptions {
  /** Extra origins for connect-src, script-src and frame-src (for example Stripe). */
  thirdParty?: { connect?: string[]; script?: string[]; frame?: string[] };
}

/**
 * Per-request nonce-based Content Security Policy plus baseline headers.
 * Next.js reads the nonce from the request CSP and applies it to its own
 * scripts; the layout passes it to next-themes' inline script.
 */
export function withSecurityHeaders(
  request: NextRequest,
  { thirdParty = {} }: SecurityHeaderOptions = {},
) {
  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
  const dev = process.env.NODE_ENV !== 'production';
  const csp = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ''} ${(thirdParty.script ?? []).join(' ')}`,
    // Radix and Tailwind set inline style attributes.
    "style-src 'self' 'unsafe-inline'",
    // Catalog images are HTTPS URLs on any host (the API stores external URLs).
    "img-src 'self' https: data: blob:",
    "font-src 'self' data:",
    `connect-src 'self' ${(thirdParty.connect ?? []).join(' ')}`,
    `frame-src 'self' ${(thirdParty.frame ?? []).join(' ')}`,
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ]
    .map((directive) => directive.trim())
    .join('; ');

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set('content-security-policy', csp);
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set('content-security-policy', csp);
  response.headers.set('x-content-type-options', 'nosniff');
  response.headers.set('referrer-policy', 'strict-origin-when-cross-origin');
  response.headers.set('x-frame-options', 'DENY');
  response.headers.set(
    'permissions-policy',
    'camera=(), microphone=(), geolocation=(), payment=(self)',
  );
  // Pages render personal data; shared caches must not store them.
  response.headers.set('cache-control', 'private, no-store');
  return response;
}

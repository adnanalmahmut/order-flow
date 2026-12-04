import { withSecurityHeaders } from '@repo/api-client/security-headers';
import type { NextRequest } from 'next/server';

export function proxy(request: NextRequest) {
  return withSecurityHeaders(request);
}

// Pages only: the API proxy, Next.js assets and static files are excluded.
// Next.js requires this matcher to be a literal in this file.
export const config = {
  matcher: [
    '/((?!api/|_next/static|_next/image|favicon.ico|demo/|.*\\.(?:svg|png|jpg|jpeg|webp|ico|woff2?)$).*)',
  ],
};

import { withSecurityHeaders } from '@repo/api-client/security-headers';
import type { NextRequest } from 'next/server';

export function proxy(request: NextRequest) {
  return withSecurityHeaders(request, {
    thirdParty: {
      connect: ['https://api.stripe.com'],
      script: ['https://js.stripe.com'],
      frame: ['https://js.stripe.com', 'https://hooks.stripe.com'],
    },
  });
}

// Pages only: the API proxy, Next.js assets and static files are excluded.
// Next.js requires this matcher to be a literal in this file.
export const config = {
  matcher: [
    '/((?!api/|_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|webp|ico|woff2?)$).*)',
  ],
};

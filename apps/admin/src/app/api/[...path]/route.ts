import { createApiProxy } from '@repo/api-client/proxy';

import { serverEnv } from '@/lib/env';

// Same-origin pass-through to the API (see @repo/api-client/proxy), created on
// first request so the build does not need runtime configuration.
let proxy: ReturnType<typeof createApiProxy> | undefined;

function handle(request: Request): Promise<Response> {
  const env = serverEnv();
  proxy ??= createApiProxy({
    apiOrigin: env.API_ORIGIN,
    edgeToken: env.ORDERFLOW_EDGE_TOKEN,
  });
  return proxy(request);
}

export const dynamic = 'force-dynamic';
export {
  handle as DELETE,
  handle as GET,
  handle as HEAD,
  handle as PATCH,
  handle as POST,
  handle as PUT,
};

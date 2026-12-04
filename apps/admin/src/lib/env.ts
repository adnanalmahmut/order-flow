import 'server-only';

import { z } from 'zod';

const schema = z.object({
  API_ORIGIN: z.url({ protocol: /^https?$/ }),
  APP_ORIGIN: z.url({ protocol: /^https$/ }),
  ORDERFLOW_EDGE_TOKEN: z.string().min(16).optional(),
});

let cached: z.infer<typeof schema> | undefined;

/**
 * Validated on first use at request time (not at build time, when deployment
 * configuration is absent). A misconfigured deployment fails its first request.
 */
export function serverEnv(): z.infer<typeof schema> {
  cached ??= schema.parse(process.env);
  return cached;
}

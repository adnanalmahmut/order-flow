import type { NextConfig } from 'next';

const config: NextConfig = {
  output: 'standalone',
  outputFileTracingRoot: new URL('../..', import.meta.url).pathname,
  poweredByHeader: false,
  reactStrictMode: true,
  typedRoutes: true,
  // Resolve metadata before streaming so every page has its <title> in the
  // initial HTML (screen readers announce it on load).
  htmlLimitedBots: /.*/,
  transpilePackages: ['@repo/ui', '@repo/api-client'],
};

export default config;

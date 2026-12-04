import dns from 'node:dns';

import { defineConfig, devices } from '@playwright/test';

// Browsers resolve *.localhost to loopback; Node does not. Requests the test
// runner makes itself (route.fetch, request fixtures) need the same mapping.
const pin = (hostname: string) =>
  hostname.endsWith('.localhost') ? '127.0.0.1' : hostname;
const lookup = dns.lookup.bind(dns);
const lookupAsync = dns.promises.lookup.bind(dns.promises);
Object.assign(dns, {
  lookup: (hostname: string, options: unknown, callback?: unknown) =>
    lookup(pin(hostname), options as dns.LookupOptions, callback as never),
});
Object.assign(dns.promises, {
  lookup: (hostname: string, options?: dns.LookupOptions) =>
    lookupAsync(pin(hostname), options ?? {}),
});

// Runs against the local stack: API on :4000, the three apps behind the HTTPS
// edge on :8443 (see docs/development-guide.md, "Frontend Applications").
export default defineConfig({
  testDir: 'e2e',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    ignoreHTTPSErrors: true,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    locale: 'en-US',
    timezoneId: 'UTC',
  },
  projects: [
    {
      name: 'desktop',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1280, height: 860 },
      },
    },
  ],
});

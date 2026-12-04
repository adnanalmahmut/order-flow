import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    tsconfigPaths: true,
  },
  test: {
    globals: true,
    root: './',
    include: ['**/*.integration.spec.ts'],
    passWithNoTests: true,
    globalSetup: ['./test/support/test-environment.ts'],
    fileParallelism: false,
    env: {
      // Never read the developer's apps/api/.env (see src/config/env-files.ts).
      ORDERFLOW_IGNORE_ENV_FILE: 'true',
      MAIL_TRANSPORT: 'local',
      MAIL_FROM: 'no-reply@example.test',
      LOG_LEVEL: 'silent',
      TRUSTED_ORIGINS: 'http://localhost:3000',
      BETTER_AUTH_RATE_LIMIT_ENABLED: 'false',
      BETTER_AUTH_SECRET:
        'test-better-auth-secret-min-32-chars-long-for-testing',
      BETTER_AUTH_URL: 'http://localhost:4000',
      BETTER_AUTH_SESSION_COOKIE_NAME: '__Host-test_session_token',
      BETTER_AUTH_CROSS_SUBDOMAIN_COOKIES_ENABLED: 'false',
      BETTER_AUTH_COOKIE_DOMAIN: '',
    },
    testTimeout: 30000,
    hookTimeout: 60000,
  },
});

import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    tsconfigPaths: true,
  },
  test: {
    globals: true,
    root: './',
    include: ['**/*.e2e-spec.ts'],
    globalSetup: ['./test/support/test-environment.ts'],
    fileParallelism: false,
    env: {
      LOG_LEVEL: 'silent',
      TRUSTED_ORIGINS: 'http://localhost:3000',
    },
    testTimeout: 30000,
    hookTimeout: 60000,
  },
});

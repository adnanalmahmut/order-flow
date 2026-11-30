import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    tsconfigPaths: true,
  },
  test: {
    globals: true,
    root: './',
    env: {
      MAIL_TRANSPORT: 'local',
      MAIL_FROM: 'no-reply@example.test',
    },
    include: ['src/**/*.spec.ts'],
    exclude: [
      '**/*.integration.spec.ts',
      '**/*.e2e-spec.ts',
      '**/node_modules/**',
    ],
  },
});

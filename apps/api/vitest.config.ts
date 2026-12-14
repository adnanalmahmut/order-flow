import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    tsconfigPaths: true,
  },
  test: {
    globals: true,
    root: './',
    // Run unit spec files sequentially so subprocess checks (depcruise, controller audits) do not contend.
    fileParallelism: false,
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

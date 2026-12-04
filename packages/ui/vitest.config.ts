import { storybookTest } from '@storybook/addon-vitest/vitest-plugin';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { playwright } from '@vitest/browser-playwright';
import { defineConfig } from 'vitest/config';

// A fresh object per project: Vitest annotates browser instances in place.
const browser = () => ({
  enabled: true,
  headless: true,
  provider: playwright(),
  instances: [{ browser: 'chromium' as const }],
});

export default defineConfig({
  test: {
    projects: [
      {
        plugins: [react()],
        test: {
          name: 'unit',
          environment: 'jsdom',
          globals: true,
          include: ['src/**/*.test.{ts,tsx}'],
          exclude: ['src/**/*.visual.test.tsx'],
        },
      },
      {
        // Every story renders in Chromium and must pass axe in both themes.
        plugins: [storybookTest({ configDir: '.storybook' }), tailwindcss()],
        test: { name: 'stories', browser: browser() },
      },
      {
        plugins: [react(), tailwindcss()],
        test: {
          name: 'visual',
          globals: true,
          include: ['src/**/*.visual.test.tsx'],
          browser: browser(),
        },
      },
    ],
  },
});

import type { Decorator, Preview } from '@storybook/react-vite';
import { useEffect, type ReactNode } from 'react';

import { TooltipProvider } from '../src/components/tooltip';

import '../src/styles/globals.css';

// Mirrors next-themes: the theme is a class on <html>.
function ThemeFrame({
  dark,
  children,
}: {
  dark: boolean;
  children: ReactNode;
}) {
  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
    document.documentElement.lang = 'en';
    document.documentElement.dir = 'ltr';
  }, [dark]);
  return (
    <TooltipProvider delayDuration={300}>
      <div className="bg-background p-6 text-foreground">{children}</div>
    </TooltipProvider>
  );
}

const withTheme: Decorator = (Story, context) => (
  <ThemeFrame dark={context.globals.theme === 'dark'}>
    <Story />
  </ThemeFrame>
);

const preview: Preview = {
  decorators: [withTheme],
  globalTypes: {
    theme: {
      description: 'Color theme',
      toolbar: {
        title: 'Theme',
        icon: 'mirror',
        items: ['light', 'dark'],
        dynamicTitle: true,
      },
    },
  },
  initialGlobals: { theme: 'light' },
  parameters: {
    layout: 'fullscreen',
    // Accessibility violations fail the story tests.
    a11y: { test: 'error' },
    controls: { matchers: { color: /(background|color)$/i } },
  },
};

export default preview;

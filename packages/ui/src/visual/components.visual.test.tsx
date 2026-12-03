import { composeStories } from '@storybook/react-vite';
import { render } from '@testing-library/react';
import { page } from 'vitest/browser';

import '../styles/globals.css';
import * as button from '../stories/button.stories';
import * as data from '../stories/data.stories';
import * as display from '../stories/display.stories';
import * as forms from '../stories/forms.stories';

// Pixel baselines for the components every application leans on. Fonts are
// bundled (Geist), so rendering is stable across Linux machines.
const cases = [
  ['buttons', composeStories(button).AllVariants],
  ['forms', composeStories(forms).AllControls],
  ['display', composeStories(display).Light],
  ['data-table', composeStories(data).Table],
] as const;

describe.each(['light', 'dark'] as const)('%s theme', (theme) => {
  beforeEach(async () => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    await page.viewport(1100, 900);
  });

  it.each(cases)('%s', async (name, Story) => {
    const { container } = render(
      <div className="w-[1000px] bg-background p-6 font-sans text-foreground">
        <Story />
      </div>,
    );
    await document.fonts.ready;
    await expect
      .element(page.elementLocator(container.firstElementChild as HTMLElement))
      .toMatchScreenshot(`${name}-${theme}`, {
        comparatorOptions: { allowedMismatchedPixelRatio: 0.01 },
      });
  });
});

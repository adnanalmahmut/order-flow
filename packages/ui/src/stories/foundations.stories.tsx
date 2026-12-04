import type { Meta, StoryObj } from '@storybook/react-vite';

const meta: Meta = { title: 'Foundations/Tokens' };
export default meta;

const colors = [
  ['background', 'foreground'],
  ['canvas', 'foreground'],
  ['card', 'card-foreground'],
  ['card-tinted', 'foreground'],
  ['primary', 'primary-foreground'],
  ['secondary', 'secondary-foreground'],
  ['muted', 'muted-foreground'],
  ['accent', 'accent-foreground'],
  ['brand', 'brand-foreground'],
  ['highlight', 'highlight-foreground'],
  ['selected', 'selected-foreground'],
  ['destructive', 'destructive-foreground'],
  ['success-surface', 'success'],
  ['warning-surface', 'warning'],
  ['info-surface', 'info'],
  ['danger-surface', 'danger'],
] as const;

function Palette() {
  return (
    <div className="grid gap-8">
      <section className="grid gap-3">
        <h2 className="text-lg font-semibold">Semantic colors</h2>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {colors.map(([bg, fg]) => (
            <div
              key={bg}
              className="flex h-20 flex-col justify-end rounded-sm border p-3 text-xs font-semibold"
              style={{ background: `var(--${bg})`, color: `var(--${fg})` }}
            >
              {bg}
              <span className="font-normal">text: {fg}</span>
            </div>
          ))}
        </div>
      </section>
      <section className="grid gap-2">
        <h2 className="text-lg font-semibold">Type scale</h2>
        <p className="text-h1 font-semibold tracking-tight">Heading 1</p>
        <p className="text-h2 font-semibold tracking-tight">Heading 2</p>
        <p className="text-h3 font-semibold">Heading 3</p>
        <p className="text-body">
          Body text for product descriptions and reading.
        </p>
        <p className="text-sm">Small interface text.</p>
        <p className="text-sm text-muted-foreground">Muted supporting text.</p>
        <p className="font-mono text-sm">Monospace · SKU-1024</p>
      </section>
      <section className="grid gap-2">
        <h2 className="text-lg font-semibold">Radii and shadows</h2>
        <div className="flex flex-wrap gap-4">
          {(['xs', 'sm', 'md', 'lg', 'xl'] as const).map((r) => (
            <div
              key={r}
              className="flex size-20 items-center justify-center border bg-card-tinted text-xs"
              style={{ borderRadius: `var(--radius-${r})` }}
            >
              {r}
            </div>
          ))}
          {(['card', 'floating', 'dropdown', 'glass'] as const).map((s) => (
            <div
              key={s}
              className="flex size-20 items-center justify-center rounded-sm bg-card text-xs"
              style={{ boxShadow: `var(--shadow-${s})` }}
            >
              {s}
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}

export const Light: StoryObj = { render: () => <Palette /> };
export const Dark: StoryObj = {
  render: () => <Palette />,
  globals: { theme: 'dark' },
};

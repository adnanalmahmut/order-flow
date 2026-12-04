import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Checks every semantic text and control pair in both themes against WCAG 2.2
// AA: 4.5:1 for text, 3:1 for control boundaries and focus indicators.
const css = readFileSync(join(import.meta.dirname, 'tokens.css'), 'utf8');

function block(selector: string): Record<string, string> {
  const start = css.indexOf(`${selector} {`);
  const body = css.slice(start, css.indexOf('\n}', start));
  return Object.fromEntries(
    [...body.matchAll(/--([\w-]+):\s*([^;]+);/g)].map((m) => [
      m[1]!,
      m[2]!.trim(),
    ]),
  );
}

const light = block(':root');
const dark = { ...light, ...block('.dark') };

function resolve(theme: Record<string, string>, name: string): string {
  let value = theme[name];
  for (let i = 0; value?.startsWith('var(') && i < 5; i++)
    value = theme[value.slice(6, -1)];
  if (!value || !/^#[0-9a-f]{6}$/i.test(value))
    throw new Error(`--${name} is not a solid hex color: ${value}`);
  return value;
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

const SURFACES = [
  'background',
  'canvas',
  'card',
  'card-tinted',
  'popover',
  'muted',
];
const TEXT_ON_SURFACES = [
  'foreground',
  'muted-foreground',
  'subtle-foreground',
  'link',
  'success',
  'warning',
  'info',
  'danger',
];
const PAIRS: Array<[string, string, number]> = [
  ...TEXT_ON_SURFACES.flatMap((fg) =>
    SURFACES.map((bg): [string, string, number] => [fg, bg, 4.5]),
  ),
  ['input', 'background', 3],
  ['input', 'card', 3],
  ['ring', 'background', 3],
  ['ring', 'card', 3],
  ['primary-foreground', 'primary', 4.5],
  ['primary-foreground', 'primary-hover', 4.5],
  ['primary-fill-foreground', 'primary-fill', 4.5],
  ['primary-fill-foreground', 'primary-fill-hover', 4.5],
  ['on-brand', 'brand', 4.5],
  ['on-brand-muted', 'brand', 4.5],
  ['brand', 'highlight', 4.5],
  ['input', 'muted', 3],
  ['secondary-foreground', 'secondary', 4.5],
  ['accent-foreground', 'accent', 4.5],
  ['destructive-foreground', 'destructive', 4.5],
  ['destructive-foreground', 'destructive-hover', 4.5],
  ['brand-foreground', 'brand', 4.5],
  ['highlight-foreground', 'highlight', 4.5],
  ['selected-foreground', 'selected', 4.5],
  ['sidebar-foreground', 'sidebar', 4.5],
  ['sidebar-active-foreground', 'sidebar-active', 4.5],
  ['success', 'success-surface', 4.5],
  ['warning', 'warning-surface', 4.5],
  ['info', 'info-surface', 4.5],
  ['danger', 'danger-surface', 4.5],
  ['primary', 'background', 4.5],
  ['primary', 'card', 4.5],
];

describe.each([
  ['light', light],
  ['dark', dark],
])('%s theme contrast', (_name, theme) => {
  it.each(PAIRS)('--%s on --%s meets %s:1', (fg, bg, min) => {
    expect(
      contrast(resolve(theme, fg), resolve(theme, bg)),
    ).toBeGreaterThanOrEqual(min);
  });
});

# Design System

`packages/ui` is the OrderFlow design system, adapted from the KAF Demo design
system (`adnanalmahmut/kaf-demo` at `c6dfeef`). Storybook:
`pnpm --filter @repo/ui storybook` (port 6006).

## Foundations

- **Tokens** (`src/styles/tokens.css`): layer 1 is the KAF palette (`--kaf-*`);
  layer 2 is the semantic layer every component uses (`--background`,
  `--primary`, `--muted-foreground`, status tokens, ...). Light and dark themes
  switch by a class on `<html>` (next-themes, as in KAF).
- **Accessibility corrections** (checked by `src/styles/tokens.test.ts`, 138
  pairs at WCAG 2.2 AA in both themes):
  - muted text `#7d8798` (3.6:1) → `#566173` (≥5.6:1 on every surface);
    subtle text `#8e99a9` (2.9:1) → `#5f6b7d`;
  - KAF's old muted gray is kept only for control borders (≥3:1);
  - dark mode gets its own primary, `#6aa3ff` with navy text (7.4:1), instead
    of the unchanged `#0047ba` (2.3:1 on navy);
  - one global focus indicator (2px ring color, 2px offset) replaces the
    focus ring KAF's buttons removed.
- **Brand:** KAF blue `#0047ba` is the primary color. The KAF yellow `#fff35d`
  survives as `--highlight` and as the `brand` button variant (blue with yellow
  text, 6.98:1) for storefront calls to action; operational screens use the
  primary blue.
- **Status tokens:** success, warning, danger, info (text and surface),
  selected, disabled (opacity), each AA-checked.
- **Typography:** Geist Sans and Geist Mono (SIL OFL 1.1) replace KAF's
  Thmanyah families, whose license is undocumented. KAF's fluid heading scale
  is kept and re-tuned for Latin text (`text-h1`, `text-h2`, `text-h3`,
  `text-body`, `text-2xs`); Tailwind's default `xs`-`4xl` remain for
  interface text.
- **Radii, shadows, motion, spacing, layout:** KAF values (6/10/16/20/24 px
  radii and pill; glass, dropdown, floating and modal shadows; smooth easing;
  75rem content and 45rem reading widths; fluid gutters and section rhythm).
- **Direction:** English and LTR only; logical utilities everywhere, enforced
  by `pnpm frontend:direction`.

## Component reuse and adaptation matrix

| KAF source | Decision | OrderFlow component | Reason |
|---|---|---|---|
| `styles/tokens.css` + `globals.css` `@theme inline` | Adapted | `styles/tokens.css`, `styles/globals.css` | Same two-layer pattern; standard shadcn names; AA corrections; status tokens added; clashing aliases (`--muted` as text, `--card` as surface) and global `p`/`h1`-`h3` styles dropped |
| `fonts.css` (Thmanyah) | Replaced | Geist via Fontsource | License undocumented; Arabic-first |
| `providers/ThemeProvider` | Reused | `theme/theme-provider` | Same next-themes setup; adds the Tooltip provider |
| `ui/ModeToggle` | Adapted | `theme/theme-toggle` | English labels and a System option, in a menu |
| `ui/Button` | Adapted | `components/button` | Kept the KAF pill shape, bold labels, primary/outline/ghost/link and the blue-and-yellow CTA (`brand`); replaced the `.btn` arrow CSS with variants; restored the focus ring; added `pending`; links via `asChild` instead of importing `next/link` |
| `ui/Badge` | Adapted | `components/badge` | Kept pill badges; tones mapped to status tokens |
| `ui/Card` | Adapted | `components/card` | Kept 16px panels and the borderless tinted card; added action and footer slots; title defaults to `h2` for heading order |
| `ui/Dialog` | Adapted | `components/dialog` | Kept mobile bottom docking and desktop centering; logical close position, English label, animations, focus return for controlled dialogs |
| `blocks/ModalBlock` | Adapted | `components/modal-block` | Kept sizes, scrollable body, footer layouts and sheet-on-mobile; visible title and description are now the accessible name and description |
| `ui/Tabs` (Base UI) | Adapted | `components/tabs` | Kept pill and line variants on Radix, so one headless library is used |
| `ui/Accordion` | Adapted | `components/accordion` | Chevron indicator, start-aligned text |
| `layout/Container`, `Section`, `ResponsiveGrid` | Adapted | `layout/container` | Same widths, gutters, rhythm and grid presets as utilities instead of global classes |
| `blocks/Header` | Adapted | `layout/site-header` | Kept the sticky glass bar; mobile menu is a Sheet with focus management |
| `blocks/Footer` | Adapted | `layout/site-header` (`SiteFooter`) | Structure only; no KAF content |
| `providers/SiteProvider` | Replaced | `components/toaster` and app layouts | Global notice-modal state replaced by toasts and route layouts |
| `blocks/AuthModalBlock` | Replaced | App auth features on `ModalBlock` | Mock logic and Arabic copy; OrderFlow uses real Better Auth flows |
| `ui/Icon` (custom paths) | Replaced | Lucide | The arrow path is RTL-oriented; Lucide covers every icon |
| `cn` package | Replaced | `lib/utils` (`clsx` + `tailwind-merge`) | Conventional, no Node 22 requirement |
| `ui/Logo`, `LoopDecoration`, `StoreBadges`, `Eyebrow`, marketing blocks, `data/`, `public/assets/` | Dropped | — | KAF branding and content, unlicensed images, Apple and Google Play trademarks |
| — | New | `input`, `label`, `select`, `checkbox`, `radio-group`, `switch`, `form` | Forms are absent from KAF; styled with KAF control radius and tokens |
| — | New | `alert-dialog`, `confirm-dialog`, `sheet`, `dropdown-menu` (non-modal), `popover` (named), `tooltip` | Overlays the dashboards need |
| — | New | `table`, `data-table`, `cursor-pager`, `search-input`, `states`, `page-header`, `breadcrumb`, `money-text`, `date-time`, `copy-button`, `avatar`, `skeleton`, `separator`, `spinner` | Data display for cursor-paged API results; dates in UTC to avoid hydration mismatches |
| — | New | `layout/app-shell` | Shared Merchant and Admin frame: sidebar, top bar, mobile navigation sheet, skip link |
| — | Not introduced | Command palette | No workflow needs it yet |

## Testing

- `pnpm --filter @repo/ui test`: unit tests in jsdom, including the token
  contrast matrix and overlay focus behavior.
- `pnpm --filter @repo/ui test:browser`: every story renders in Chromium with
  axe (`a11y.test: 'error'`), in light and dark; visual baselines for buttons,
  form controls, display components and the data table in both themes
  (`src/visual/__screenshots__`). Update baselines with
  `pnpm --filter @repo/ui exec vitest run --project visual --update` and
  review the images in the PR.

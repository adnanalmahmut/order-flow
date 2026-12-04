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
  - dark mode gets its own primary for text and links, `#6aa3ff` (7.4:1 on
    navy), instead of the unchanged `#0047ba` (2.3:1 on navy); filled buttons
    keep KAF's `#0047ba` in both themes through `--primary-fill` (white label
    8.6:1);
  - field borders keep the 3:1 `--input` gray (KAF's `border-subtle` is too
    faint to identify a control); fields use KAF's muted fill;
  - one global focus indicator (2px ring color, 2px offset) replaces the
    focus ring KAF's buttons removed.
- **Brand:** KAF blue `#0047ba` is the primary color and the KAF yellow
  `#fff35d` the accent (`--highlight`). Calls to action use KAF's concentric
  pill (`<Button arrow>`): the `brand` variant is blue with a yellow label and
  yellow arrow capsule, `yellow` is the inverse for blue panels, and `outline`
  carries the yellow capsule on a transparent pill. The capsule widens behind
  the label on hover and keyboard focus (`.btn-cta` in `globals.css`).
- **Logo:** the OrderFlow wordmark from KAF (`public/assets/logo.png`, 631x250)
  is kept once, in `packages/ui/assets/logo.png`.
  `scripts/sync-brand-assets.mjs` copies it into each application's
  `public/brand/` before `dev` and `build` (the copies are ignored by git), and
  Storybook serves the same folder. `components/logo` renders it at KAF's
  widths (`sm` 64 px, `md` 72/84 px, `lg` 96/112 px) with intrinsic width and
  height, and inverts it to white in dark mode or on blue (`variant="white"`).
  It renders no link, so the package stays independent of Next.js; each
  application's `Brand` wraps it in its router link.
- **Storefront surfaces** (KAF `tokens.css`): `--surface-glass` for the
  floating header, `--hero-top`, `--hero-bottom` and `--hero-glow` for hero
  bands, `--loop-*` for loop decorations, `--on-brand` and `--on-brand-muted`
  for text on the brand blue (KAF's dimmer on-blue tints fail AA for small
  text).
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
| `ui/Button` + `globals.css` `.btn` | Adapted | `components/button` | Kept the KAF pill shape, bold labels and variants; the concentric arrow call to action is `arrow` with `brand`, `yellow` or `outline`; restored the focus ring; added `pending`; links via `asChild` instead of importing `next/link` |
| `ui/Badge` | Adapted | `components/badge` | Kept pill badges; tones mapped to status tokens |
| `ui/Card` | Adapted | `components/card` | Kept 16px panels and the borderless tinted card; added action and footer slots; title defaults to `h2` for heading order |
| `ui/Dialog` | Adapted | `components/dialog` | Kept mobile bottom docking and desktop centering; logical close position, English label, animations, focus return for controlled dialogs |
| `blocks/ModalBlock` | Adapted | `components/modal-block` | Kept sizes, KAF's viewport heights, scrollable body, footer layouts and sheet-on-mobile; a header without a title is KAF's Back/Close row; the visible title and description are the accessible name and description (`ModalBlockTitle`, `ModalBlockDescription` when they sit in the body) |
| `ui/Tabs` (Base UI) | Adapted | `components/tabs` | Kept pill and line variants on Radix, so one headless library is used |
| `ui/Accordion` | Adapted | `components/accordion` | Chevron indicator, start-aligned text |
| `layout/Container`, `Section`, `ResponsiveGrid` | Adapted | `layout/container` | Same widths, gutters, rhythm and grid presets as utilities instead of global classes |
| `blocks/Header` | Adapted | `layout/site-header` | Transparent over the hero band, then KAF's floating glass bar after 24 px of scroll; centered navigation; mobile menu is a Sheet with focus management |
| `blocks/Footer` | Adapted | `layout/site-header` (`SiteFooter`) | KAF's four-column grid (logo and description, link columns) and bottom bar; OrderFlow links |
| `blocks/HeroBlock`, `TickerBlock` | Adapted | `layout/page-band`, `components/ticker`, storefront `home-hero` | Hero band reaching under the header, loop decorations, eyebrow, heading and CTA pair; the art is real catalog products; the ticker lists capabilities the product has, pauses on hover and focus, and stops with reduced motion |
| `blocks/ServiceGridBlock`, `BenefitsBlock`, `OfferBlock`, `FaqBlock` | Adapted | storefront `category-grid`, `benefits`, `merchant-offer`, `home-faq` | KAF composition and proportions with commerce content: categories from the API, shopping benefits, the merchant invitation and FAQ answers that describe current behavior |
| `ui/Logo` | Reused | `components/logo` | Same asset, widths and dark-mode inversion; no link inside |
| `ui/LoopDecoration`, `ui/Eyebrow` | Reused | `components/loop-decoration`, `components/eyebrow` | Same paths and draw-in animation; eyebrow pill with a Lucide icon |
| `providers/SiteProvider` | Replaced | `components/toaster` and app layouts | Global notice-modal state replaced by toasts and route layouts |
| `blocks/AuthModalBlock` | Adapted | `auth/` (`AuthModal`) | KAF's layout reproduced: XL width, viewport height, Back at the start and Close at the end, a 28rem column led by the logo with heading and description, filled fields, the link row under the password, and a full-width action (an outline Back beside it on form steps). KAF's mock logic, OTP and magic-link steps are not used; the steps are OrderFlow's Better Auth flows |
| `ui/Icon` (custom paths) | Replaced | Lucide | The arrow path is RTL-oriented; Lucide covers every icon |
| `cn` package | Replaced | `lib/utils` (`clsx` + `tailwind-merge`) | Conventional, no Node 22 requirement |
| `StoreBadges`, `DownloadBannerBlock`, `ComparisonBlock`, `CoverageBlock`, `StepsBlock`, `ExtrasBlock`, `AboutBlock`, blog blocks, `data/`, photographic assets | Not used | — | Home-cleaning and app-download content with no OrderFlow equivalent |
| — | New | `input`, `label`, `select`, `checkbox`, `radio-group`, `switch`, `form` | Forms are absent from KAF; styled with KAF control radius and tokens |
| — | New | `alert-dialog`, `confirm-dialog`, `sheet`, `dropdown-menu` (non-modal), `popover` (named), `tooltip` | Overlays the dashboards need |
| — | New | `table`, `data-table`, `cursor-pager`, `search-input`, `states`, `page-header`, `breadcrumb`, `money-text`, `date-time`, `copy-button`, `avatar`, `skeleton`, `separator`, `spinner` | Data display for cursor-paged API results; dates in UTC to avoid hydration mismatches |
| — | New | `layout/app-shell` | Shared Merchant and Admin frame: sidebar, top bar, mobile navigation sheet, skip link |
| — | Not introduced | Command palette | No workflow needs it yet |

## Authentication modal

`packages/ui/src/auth/` is one presentation used by all three applications:

- `auth-modal.tsx` composes the KAF frame and owns the shared pending state;
- `auth-steps.tsx` maps each view to its heading, body and footer actions;
- `sign-in-form.tsx`, `sign-up-form.tsx`, `password-forms.tsx` and
  `inbox-notice.tsx` hold the forms and status panels;
- `auth-form-kit.tsx` holds the field, alert, link and submit helpers and the
  validation rules; `auth-types.ts` the public types.

Footer actions submit their step's form through the `form` attribute. The
applications supply every network call (`AuthModalHost`), so the package
knows no API.

## Testing

- `pnpm --filter @repo/ui test`: unit tests in jsdom, including the token
  contrast matrix and overlay focus behavior.
- `pnpm --filter @repo/ui test:browser`: every story renders in Chromium with
  axe (`a11y.test: 'error'`), in light and dark; visual baselines for buttons,
  form controls, display components and the data table in both themes
  (`src/visual/__screenshots__`). Update baselines with
  `pnpm --filter @repo/ui exec vitest run --project visual --update` and
  review the images in the PR.
- Stories cover the logo, eyebrow, ticker and page band (`Brand/KAF
  storefront`) and every authentication step (`Auth/Modal`) in both themes.
- `e2e/branding.spec.ts` checks that each application serves the canonical
  logo byte for byte and shows it in the header, footer, dashboard sidebar and
  the sign-in modal.

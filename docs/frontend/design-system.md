# Design System

`packages/ui` (`@repo/ui`) is the shared OrderFlow design system. Storybook: `pnpm --filter @repo/ui storybook` (port 6006).

## Foundations

- **Tokens** (`src/styles/tokens.css`): Layer 1 defines the base palette (`--palette-*`); Layer 2 is the semantic layer every component consumes (`--background`, `--primary`, `--muted-foreground`, status tokens, and surface tokens). Light and dark themes switch via a class on `<html>` (`next-themes`).
- **Accessibility corrections** (verified by `src/styles/tokens.test.ts` across 138 pairs at WCAG 2.2 AA in both themes):
  - muted text `#566173` (at least 5.6:1 on every light surface) and subtle text `#5f6b7d`, while `#7d8798` is reserved strictly for >=3:1 control borders;
  - dark mode uses `#6aa3ff` (`--primary`) for text and links on navy surfaces (7.4:1 contrast), while filled buttons retain `#0047ba` (`--primary-fill`) with white labels (8.6:1 contrast) in both themes;
  - field borders use the 3:1 `--input` border token on muted inputs;
  - one global 2px focus indicator with 2px offset (`:focus-visible`) applies consistently to every interactive element.
- **Brand:** OrderFlow primary blue `#0047ba` and yellow accent `#fff35d` (`--highlight`). Primary calls to action use `<Button arrow>` with concentric pill styling (`brand` blue with yellow label and arrow capsule, `yellow` inverse for blue panels, and `outline` with transparent pill and yellow capsule), widening behind the label on hover and keyboard focus (`.btn-cta` in `globals.css`).
- **Logo:** OrderFlow's wordmark asset (`packages/ui/assets/logo.png`, `631x250`) is stored once in the repository and owned by OrderFlow. `scripts/sync-brand-assets.mjs` copies it into each application's `public/brand/` before `dev` and `build` (copies are gitignored), and Storybook serves the same directory. `components/logo` renders it at fixed widths (`sm` 64 px, `md` 72/84 px, `lg` 96/112 px) with intrinsic dimensions and white inversion in dark mode or on blue surfaces (`variant="white"`). It renders no link so `@repo/ui` stays independent of Next.js; each app's `Brand` wraps it in a router link.
- **Storefront surfaces:** `--surface-glass` for the floating scrolled header, `--hero-top`, `--hero-bottom`, and `--hero-glow` for hero bands, `--loop-*` for background loop decorations, and `--on-brand` / `--on-brand-muted` for high-contrast text on brand blue.
- **Status tokens:** success, warning, danger, info (text and surface), selected, and disabled (opacity), all AA-checked.
- **Typography:** Geist Sans and Geist Mono (`@fontsource-variable/geist`, `@fontsource-variable/geist-mono`, SIL OFL 1.1) with fluid heading scale utilities (`text-h1`, `text-h2`, `text-h3`, `text-body`, `text-2xs`) alongside Tailwind defaults (`xs`–`4xl`).
- **Radii, shadows, motion, spacing, layout:** 6/10/16/20/24 px radii and pill controls; glass, dropdown, floating, and modal shadows; smooth cubic-bezier transitions with reduced-motion support; `75rem` content and `45rem` reading widths with fluid gutters and section rhythm.
- **Direction:** English and LTR only; logical utilities everywhere, enforced by `pnpm frontend:direction`.

## Component Inventory

| Area | Exports in `@repo/ui` | Purpose |
|---|---|---|
| Foundations & styling | `styles/tokens.css`, `styles/globals.css`, `lib/utils` (`cn`) | Two-layer tokens, Tailwind v4 `@theme inline` rules, `.btn-cta`, focus ring, reduced motion |
| Theme | `theme/theme-provider`, `theme/theme-toggle` | `next-themes` class toggle (`light`/`dark`/`system`) with `TooltipProvider` |
| Brand & storefront chrome | `components/logo`, `components/eyebrow`, `components/ticker`, `components/loop-decoration`, `layout/page-band`, `layout/container`, `layout/site-header` (`SiteHeader`, `SiteFooter`) | Storefront header/footer, hero band, decorative loop ribbon, ticker, layout containers, grids |
| Actions & pills | `components/button`, `components/badge`, `components/filter-pills`, `components/copy-button` | Pill buttons, CTA arrow variants, semantic badges, single-choice filter pills |
| Cards & surfaces | `components/card`, `components/accordion`, `components/tabs`, `components/separator` | 16px default/tinted/outline cards, Radix tabs (`pill`/`line`), accessible accordion |
| Overlays | `components/dialog`, `components/modal-block`, `components/alert-dialog`, `components/confirm-dialog`, `components/sheet`, `components/dropdown-menu`, `components/popover`, `components/tooltip`, `components/toaster` | Centered/bottom-docked dialogs, controlled opener focus return (`useReturnFocus`), non-modal menus, named popovers, toasts |
| Forms | `components/input`, `components/label`, `components/select`, `components/checkbox`, `components/radio-group`, `components/switch`, `components/form` | Filled inputs, React Hook Form wrappers, accessible error binding |
| Data & operational frames | `components/table`, `components/data-table`, `components/cursor-pager`, `components/search-input`, `components/states`, `components/page-header`, `components/breadcrumb`, `components/money-text`, `components/date-time`, `components/avatar`, `components/skeleton`, `components/spinner`, `layout/app-shell` | TanStack v8 tables, cursor pagination, UTC hydration-safe timestamps, Merchant & Admin shells |
| Authentication modal | `auth/` (`AuthModal` and step forms) | Shared modal presentation used by Storefront, Merchant, and Admin via app-supplied Better Auth callbacks |

## Authentication Modal

`packages/ui/src/auth/` holds one shared presentation layer used by all three applications:

- `auth-modal.tsx` renders the modal frame (XL width on desktop, Back/Close action row, 28rem narrow column) and owns shared pending state;
- `auth-steps.tsx` maps each step (`sign-in`, `sign-up`, `forgot-password`, `reset-password`, status panels) to its heading, body, and footer actions;
- `sign-in-form.tsx`, `sign-up-form.tsx`, `password-forms.tsx`, and `inbox-notice.tsx` hold the form inputs and status panels;
- `auth-form-kit.tsx` provides field, alert, link, submit helpers, and validation rules; `auth-types.ts` defines the public contracts.

Footer actions submit their active form via the HTML `form` attribute. Each application supplies its own Better Auth handlers (`AuthModalHost`) so `@repo/ui` remains decoupled from API transport.

## Testing

- `pnpm --filter @repo/ui test`: unit tests in jsdom, including the token contrast matrix and overlay focus restoration.
- `pnpm --filter @repo/ui test:browser`: every story renders in Chromium with axe (`a11y.test: 'error'`) in light and dark themes, plus pixel visual baselines for buttons, form controls, display components, and data tables (`src/visual/__screenshots__`). Update baselines with `pnpm --filter @repo/ui exec vitest run --project visual --update` and review screenshots in PRs.
- Stories cover the logo, eyebrow, ticker, and page band (`Brand/Storefront`) and every authentication step (`Auth/Modal`) in both themes.
- `e2e/branding.spec.ts` checks that each application serves the canonical logo byte-for-byte and displays it in the header, footer, dashboard sidebar, and sign-in modal.

# Frontend Architecture and Design System Plan

Status: **proposal for review**. Nothing here is implemented. Sources: the
OrderFlow API contracts (`apps/api/openapi.json`, controllers, Better Auth
configuration, `packages/authz-policy`) at `v0.9.4`, and the KAF Demo source
(`adnanalmahmut/kaf-demo` at `c6dfeef`). Dated 2026-12-04.

## Decisions requested

| # | Decision | Recommendation |
|---|---|---|
| D1 | Auth topology | Each app proxies `/api/*` to the API on its own origin; one host-only session per app (section 5) |
| D2 | Shared packages | `packages/ui` (tokens included), `packages/api-client` (business client plus `./auth` subpath); no separate `design-tokens` or `auth-client` packages |
| D3 | Brand palette | Keep KAF's blue primary scale and navy dark surfaces; drop the KAF yellow accent; darken muted text to pass WCAG AA |
| D4 | Typography | Drop Thmanyah (license undocumented); use Geist Sans and Geist Mono (SIL OFL 1.1) through `next/font` |
| D5 | Headless library | Radix only (`radix-ui`); replace KAF's single Base UI component (Tabs) |
| D6 | Table library | TanStack Table v8 (`8.21.3`), which shadcn's data table targets; v9 changed its API |
| D7 | Backend prerequisites | Approve stage F0 (named OpenAPI schemas, permission helper) and, before any deployment, client-IP propagation through the frontend proxies |

## 1. Frontend readiness assessment

**Ready**

- Every business route is in `openapi.json`, validated by Zod, covered by the
  OpenAPI drift check and `oasdiff` breaking-change CI (ADR 0005 already names
  the storefront, merchant portal and admin dashboard as intended clients).
- Errors are uniformly RFC 9457 `application/problem+json` with a stable
  `code`, `requestId` and field-level `errors[{path, code, message}]`.
- Cursor pagination is uniform: `?cursor&limit` (1-100, default 20) returning
  `{items, nextCursor}`.
- Money is integer minor units, USD only, so formatting is a pure display
  concern.
- Checkout creation is idempotent (`Idempotency-Key` UUID header) and
  inventory adjustments are idempotent (`operationId` in the body); payment
  initiation is naturally idempotent per checkout.
- Better Auth already provides sign-up, email verification, sign-in,
  password reset and change, session listing and revocation, platform user
  administration and organization membership.
- `TRUSTED_ORIGINS` accepts several exact origins and feeds Better Auth, CORS
  and CSRF alike.
- `@repo/authz-policy` is dependency-free ESM and can be consumed by frontends.

**Blocking gaps (must change before or during the frontend work)**

| Gap | Effect | Proposed resolution |
|---|---|---|
| Only 16 named schemas; catalog, store, cart, checkout, order, inventory and onboarding bodies are inline | Orval generates anonymous, unstable type names | F0: add `.meta({ id })` to the Zod schemas; the wire format does not change, verified by `oasdiff` |
| Better Auth routes are not in `openapi.json` | Cannot be generated | Use the official Better Auth client (`createAuthClient` with `adminClient`, `organizationClient`) |
| Rate limits key on the client IP (`ThrottlerGuard`, 100 per minute) | Requests through a frontend server share the server's IP, so the storefront would throttle itself | Before deployment: forward the client IP from the frontend proxy and trust only that hop (`HTTP_TRUST_PROXY`), with tests that spoofed headers stay ignored |
| No frontend `can()` evaluation; role evaluation lives in the API's Better Auth access control | UI cannot hide actions a role lacks | F0: pure `hasPermission(role, resource, action)` in `@repo/authz-policy`, tested against the API's evaluation; UI gating only, the API stays authoritative |

**Missing backend capabilities (not to be invented; the UI plans around them)**

- Storefront: product lookup by slug (product URLs use the ID), stock on
  product pages (availability appears only in cart and quote), sorting and
  price filters, guest cart (the cart requires sign-in), addresses, shipping,
  taxes, promotions, wishlist, reviews, social sign-in, account deletion and
  email change (disabled in Better Auth).
- Merchant: image upload (products take HTTPS image URLs, up to 8), store logo
  and banner, store unpublish, product delete and variants, fulfilment and
  shipping, refunds, customer details on orders, analytics, payouts, and
  invitation emails (invitations can be created, but no email is sent).
- Admin: listing all organizations and their members, product moderation,
  category unarchive and hierarchy, manual refunds, analytics, audit log,
  search on admin lists, and two-factor authentication for administrators.
- Lists are ordered by `id DESC` over random UUIDs, so stores, products,
  categories and applications appear in arbitrary order. A deterministic
  `createdAt` order is a small backend change worth scheduling before the
  dashboards ship; until then the UI must not imply chronological order.
- No Stripe publishable-key configuration exists; the storefront holds its own
  test-mode key. Payments are `disabled` in staging, where initiation returns
  503 `PAYMENT_PROVIDER_UNAVAILABLE`.

## 2. KAF component reuse and adaptation matrix

KAF is a single Next.js 16.4.6 / React 19.3.1 / Tailwind 4.3.5 marketing app
(shadcn `new-york`, CSS-variable theme in `@theme inline`, next-themes). It has
about 14 restyled primitives and no form, table, menu, toast or sidebar
components. It ships no license files, no tests, no Storybook and no linting.

| KAF source | Decision | Adaptation |
|---|---|---|
| Token architecture: `tokens.css` plus `@theme inline`, `.dark` custom variant | Adapt | Keep the two-layer pattern. Rename to standard shadcn semantics (`--background`, `--card`, `--muted`, `--accent`, `--destructive`, `--chart-*`, `--sidebar-*`) and drop KAF's clashing aliases (`--muted` as text, `--card` as surface) and self-referencing theme names |
| Brand and ink colors | Adapt | Keep the blue primary scale (`#0047ba` gives 8.0:1 on white) and add a lighter dark-mode primary (today 2.3:1 on the dark page). Darken `ink-muted` (3.6:1) and replace `ink-subtle` and `ink-faint` (2.9:1, 2.5:1) to reach AA. Replace the yellow accent with a neutral accent. Add success, warning, info and destructive. Convert to OKLCH |
| Dark surfaces (navy slate) | Reuse | Values carried over; checked for contrast |
| Radii (6-28 px, pill) | Adapt | Keep the scale; base `--radius` 10 px for the dashboards, 16 px allowed in the storefront |
| Shadows (`glass`, `dropdown`, `floating`, `modal`) | Adapt | Keep; lighter variants for dense dashboards |
| Spacing, containers (75rem, 45rem), fluid gutters, 4/8/12 grid | Reuse | Expressed as Tailwind theme values instead of global CSS classes |
| Type scale (14/15 px base, fluid headings) | Adapt | Tuned for Arabic display type; use Tailwind's default scale for dashboards and keep the fluid headings for the storefront |
| Thmanyah fonts, `fonts.css` | Drop | No license or source documented; Arabic-first |
| Motion and z-index tokens, reduced-motion rule | Reuse | z-index moved to theme names |
| Global `p` and `h1`-`h3` styles | Drop | They leak into every component |
| `ThemeProvider` (next-themes, `class`, system default) | Reuse | Unchanged |
| `ModeToggle` | Adapt | English labels and a System option, through `DropdownMenu` |
| `cn` package | Replace | `clsx` plus `tailwind-merge` in `lib/utils` (the shadcn default) |
| `Button` | Replace | Stock shadcn Button with a visible focus ring (KAF removes it with `outline-none`). The KAF arrow-pill CTA may survive as one storefront-only variant |
| `Badge`, `Card` | Replace | Stock shadcn, plus status badge variants |
| `Accordion` | Adapt | Chevron indicator; `text-right` becomes `text-start` |
| `Dialog` | Adapt | Keep mobile bottom-docking and desktop centering; close button at `end-4`; English label; enter and exit animation with reduced-motion fallback |
| `ModalBlock` (size, height, header, body, footer layouts) | Adapt | KAF's most valuable composite. Logical positioning, visible title wired to `DialogTitle`, description no longer duplicating the title. Add `AlertDialog` and `Sheet` siblings |
| `Tabs` (Base UI) | Replace | Radix-based shadcn Tabs, keeping KAF's pill and line variants |
| Layout: `Container`, `Section`, `FullBleedSection`, `ResponsiveGrid` | Adapt | Utility-based, legacy aliases removed; mainly for the storefront |
| `Header` (glass sticky nav) | Adapt | Storefront only; the mobile menu becomes a `Sheet` with focus management and Escape handling |
| `SiteProvider` (global modal state plus chrome) | Replace | Route-group layouts; notices through Sonner |
| `Icon` (custom paths) | Drop | Lucide; the KAF arrow is drawn RTL-forward |
| `Logo`, `LoopDecoration`, `StoreBadges`, `Eyebrow`, every marketing block, `data/`, `public/assets/` | Drop | KAF branding and content, unlicensed images, Apple and Google Play trademarks |
| `AuthModalBlock` | Drop | Mock logic; reference only for step layout. OrderFlow auth uses pages, real Better Auth flows and shadcn forms |

**RTL to LTR conversion:** the components carried over have about ten physical
utilities (`text-right`, `left-4`, `-right-1`, `pl-`/`pr-`) and Arabic
`aria-label`s. All carried-over code uses logical utilities only (`ms`/`me`,
`ps`/`pe`, `start`/`end`, `text-start`). A lint check in CI rejects physical
direction utilities in `packages/ui` and the apps, with a documented
allowlist. `<html lang="en" dir="ltr">` everywhere.

**Licensing:** nothing binary is transferred from KAF. Code patterns are the
repository owner's own; npm dependencies are MIT, ISC or Apache-2.0. Geist is
OFL 1.1 and Lucide is ISC; both notices are recorded in `packages/ui`.

## 3. Workspace architecture

```
apps/
  api/            existing NestJS API and worker (unchanged)
  admin/          @app/admin       Next.js, platform administrators
  merchant/       @app/merchant    Next.js, organization members
  storefront/     @app/storefront  Next.js, public catalog and customers
packages/
  authz-policy/   @repo/authz-policy (existing; gains hasPermission)
  ui/             @repo/ui         tokens, theme, primitives, layout and shells
  api-client/     @repo/api-client Orval output, fetch mutator, problem
                                   handling, query defaults; ./auth subpath
                                   with the Better Auth client and the
                                   server-side session helper
```

- **Why not `design-tokens` and `auth-client` packages:** the tokens have one
  consumer (the UI package's CSS, which apps import), and the auth client is a
  few lines of configuration over the same API origin and error model. Either
  can be split out later without changing the apps.
- **Dependency rules (dependency-cruiser):**
  - `ui` imports neither `api-client` nor `authz-policy`, and contains no
    business vocabulary.
  - Apps never import each other.
  - `packages/*` never import `apps/*` (existing rule).
  - Modules marked `server-only` are never imported by client components.
- **App internals:** App Router with route groups. `app/` holds routes,
  `features/<area>/` holds feature components and hooks, `lib/` holds
  app-level configuration. Feature components call generated hooks; they never
  call `fetch` directly.
- **Separately deployable:** each app builds to a standalone Next.js output
  with its own origin, environment and container image. Nothing is shared at
  runtime.

## 4. Dependency and version compatibility

Toolchain today: Node `26.13.1` (`.nvmrc`), pnpm `12.16.1` locally but
`version: 10` in CI, TypeScript `^6.0.2`, Zod `^4.6.7`, Vitest `^4.1.2`,
oxlint with type-aware rules, Prettier `^3.4.2`, Better Auth `1.7.28`.

| Package | Proposed | Compatibility notes |
|---|---|---|
| next | 16.4.6 | Same as KAF; Node >= 20.9. 16.5.0 is two days old; reassess at F1 |
| react, react-dom | 19.3.1 | Same as KAF; all peers accept 19 |
| tailwindcss, @tailwindcss/postcss | 4.3.5 | Same as KAF |
| typescript | ^6.0.2 (workspace) | Keep the repo's version, not KAF's 7.0.2; Storybook 11 accepts ^6 |
| radix-ui | 1.8.1 | Unified package used by current shadcn |
| shadcn (CLI, dev only) | 4.24.0 | Components are copied into `packages/ui` and owned there |
| lucide-react | 1.87.0 | ISC |
| next-themes | 0.4.6 | Same as KAF |
| class-variance-authority, clsx, tailwind-merge | 0.7.1, latest 2.x, 3.7.x | shadcn defaults |
| @tanstack/react-query | 5.108.x | React 18 or 19 |
| @tanstack/react-table | 8.21.3 | See D6 |
| react-hook-form, @hookform/resolvers | 7.92.x, 7.0.x | Resolvers accept Zod ^4 |
| zod | ^4.6.7 (workspace) | Shared with the API |
| orval | 8.51.0 | Node >= 22.18; can emit React Query hooks, Zod schemas and MSW mocks |
| better-auth (client) | 1.7.28 | Exact match with the API; peers accept Next 16 and React 19 |
| @stripe/react-stripe-js, @stripe/stripe-js | 8.x | Storefront only, behind a test-mode flag |
| vitest, @testing-library/react | ^4.1.2, 16.3.x | Workspace Vitest version |
| storybook, @storybook/nextjs-vite, @storybook/addon-a11y | 11.0.2 | Next 15 or 16, TypeScript 5.9 to 7 |
| @playwright/test, @axe-core/playwright | 1.65.x, 4.14.x | Next declares an optional Playwright peer >= 1.51 |
| msw | 3.x | Component and story mocking from Orval output |
| server-only | 0.0.1 | Guards server modules |

- **Policy:** exact pins for runtime dependencies. Every version must satisfy
  pnpm's `minimumReleaseAge`, with no new exclusions, and pass
  `pnpm audit --prod`; the final pins are confirmed in F1 with an install and
  build.
- **Linting:** oxlint, matching the API, with the `react`, `jsx-a11y`,
  `nextjs` and `import` plugins. `next lint` no longer exists in Next 16, and
  adding ESLint for the frontends would split the toolchain.
- **pnpm version:** CI installs pnpm 10 while development uses 12. F1 adds a
  `packageManager` pin and aligns CI, because a frontend lockfile
  intensifies the drift.

## 5. Authentication and API integration

### Constraints taken from the backend (unchanged)

- The session cookie is `__Host-` prefixed, `HttpOnly; Secure; SameSite=Lax;
  Path=/`, and has no `Domain`, so it can never be shared across hosts.
- Business API CSRF uses Fetch Metadata: `GET`, `HEAD` and `OPTIONS` pass;
  `Sec-Fetch-Site` `same-origin` or `none` passes; otherwise the `Origin` must
  be trusted. Better Auth separately requires a trusted `Origin` on every
  cookie-bearing non-GET request and validates `callbackURL` and `redirectTo`.
- The business API ignores the session's `activeOrganizationId`; organization
  scope comes only from the `:organizationId` path, checked against
  membership.

### Proposed topology (D1)

```
browser --(same origin)--> admin.example     /api/* --proxy--> API
browser --(same origin)--> merchant.example  /api/* --proxy--> API
browser --(same origin)--> shop.example      /api/* --proxy--> API
```

- Each app exposes `/api/*` on its own origin and passes it through to the API
  unchanged: method, body, `Cookie` and `Set-Cookie`. The browser therefore
  never makes a cross-origin call, CORS is unused, and Better Auth sets its
  `__Host-` cookie on the app's own host.
- Each application has its own session. An administrator session never
  exists on the storefront host, and signing in to one app does not sign in to
  another. This is a deliberate isolation property, documented for users.
- `TRUSTED_ORIGINS` lists the three app origins (plus the API's own origin).
  Browsers send the app origin as `Origin`, which satisfies both CSRF layers
  without any token or custom header.
- No token ever reaches JavaScript: no `localStorage`, `sessionStorage` or
  readable cookies, and no bearer tokens. The Better Auth client runs in
  cookie mode against the same-origin `/api/auth`.
- **Server rendering:** server components call the API's internal origin
  directly, forwarding only the incoming `Cookie` header, through one
  `server-only` helper per app. `getSession()` calls
  `GET /api/auth/get-session`; protected layouts call it and redirect or
  render 403. Next.js `proxy.ts` (formerly middleware) only does optimistic
  redirects when no session cookie is present; the authoritative check is
  always in the server layout plus the API.
- **Mutations** run in the browser through the same-origin proxy (TanStack
  Query mutations from generated hooks). Server Actions are not used for API
  mutations, because they would need to fabricate an `Origin` for Better Auth
  and would duplicate the CSRF reasoning.
- **Email links:** Better Auth builds links to the API origin
  (`/api/auth/verify-email`, `/api/auth/reset-password/{token}`), which then
  redirect to the `callbackURL` or `redirectTo` the app supplied. Each app
  passes its own absolute URLs, which must be trusted origins. Verification
  does not sign the user in (`autoSignInAfterVerification: false`), so the
  landing page offers sign-in.
- **Client IP (before deployment):** the proxies append the client address to
  `X-Forwarded-For`, and the API trusts exactly the proxy hop, so rate limits,
  Better Auth limits and logs keep per-user attribution. This is
  configuration and proxy hardening, scheduled with the postponed
  infrastructure work and tested there.

### API client (`@repo/api-client`)

- Orval generates React Query hooks and Zod schemas from `apps/api/openapi.json`
  into a committed `generated/` directory. CI regenerates the client and fails
  on drift, alongside the existing OpenAPI drift check.
- One fetch mutator handles every call:
  - `credentials: 'same-origin'`, `Accept: application/json`;
  - `application/problem+json` parsed into a typed `ApiProblem` (`status`,
    `code`, `detail`, `requestId`, `errors`);
  - Better Auth's `{code, message}` errors normalized into the same shape,
    with the source recorded;
  - no automatic retry for any non-GET request.
- **Query defaults:**
  - GET queries retry at most twice, and only on network errors, 502, 503
    and 504; never on 4xx;
  - mutations never retry;
  - `401` clears the cached session and routes to sign-in;
  - `429` surfaces "Too many requests"; nothing retries automatically.
- **Problem rendering:** field `errors` map to React Hook Form fields by
  `path`; known `code`s map to English messages in one table keyed by the
  problem registry; anything else shows the `detail` plus the `requestId` for
  support. 5xx responses never show server text.
- **Checkout idempotency:**
  - One UUID per checkout attempt, created when the customer confirms a
    quote. It is kept in component state and `sessionStorage` (it is not a
    credential) until a terminal result.
  - On a network failure, the same key and the same `quoteToken` are resent,
    and only by an explicit user action.
  - `CHECKOUT_QUOTE_CHANGED` or `CHECKOUT_IDEMPOTENCY_CONFLICT` discards the
    key and re-quotes.
  - Inventory adjustments use the same pattern with `operationId`.
- **Money and dates:** one formatter turns minor units into USD with
  `Intl.NumberFormat('en-US')`. Arithmetic never happens in the UI; totals
  always come from the API.
- **Authorization in the UI:** `hasPermission` from `@repo/authz-policy`
  hides actions the role lacks. The API's 403 problems remain authoritative
  and are rendered as such.
- **Payments:** the storefront uses Stripe Payment Element with the
  `clientSecret` from `POST /checkouts/{id}/payment` and a test-mode
  publishable key from its environment. Confirmation is webhook-driven, so the
  UI polls `GET /checkouts/{id}/payment` with backoff, up to a bound. When
  the provider is disabled (503), the UI says payments are unavailable; the
  checkout expires after its 15-minute hold.
- **Security headers:** every app sets a nonce-based CSP (Stripe origins on
  the storefront payment pages only), `frame-ancestors 'none'`,
  `Referrer-Policy: strict-origin-when-cross-origin` and HSTS through the
  proxy. Images are external HTTPS URLs from the catalog, so `img-src` allows
  `https:` and `next/image` is not used for them.

## 6. Shared UI component inventory (`@repo/ui`)

- **Foundation:** `tokens.css`, `theme.css` (`@theme inline`), base layer,
  `ThemeProvider`, `ThemeToggle` (light, dark, system), `cn`, font setup,
  focus and reduced-motion rules.
- **Primitives (shadcn, owned and adapted):**
  - actions: Button, ButtonGroup;
  - forms: Input, Textarea, Label, Select, Checkbox, RadioGroup, Switch,
    Form (React Hook Form bindings, Zod-agnostic);
  - display: Badge (status variants), Card, Separator, Avatar, Skeleton,
    Table;
  - overlays: Tooltip, Popover, DropdownMenu, Command, Dialog plus ModalBlock
    (from KAF), AlertDialog, Sheet;
  - navigation and structure: Tabs, Accordion, Breadcrumb;
  - feedback: Sonner toasts.
- **Composites (business-agnostic):**
  - `DataTable` (TanStack Table v8: column visibility, row actions, loading,
    empty and error states);
  - `CursorPager` ("Load more" or next and previous over `nextCursor`; no page
    numbers, because there are no totals);
  - `EmptyState`, `ErrorState` (shows a `requestId`), `PageHeader`,
    `ConfirmDialog`, `FormField`, `MoneyText`, `DateTime`, `CopyButton`;
  - `SearchInput` (debounced).
- **Layout:**
  - `Container`, `Section`, `ResponsiveGrid` (from KAF);
  - `AppShell` with Sidebar, top bar and breadcrumbs (admin and merchant);
  - `StorefrontShell` with the KAF-derived sticky header, Sheet-based mobile
    navigation and footer.
- **Not shared:** anything naming orders, products or roles. Those live in
  the apps' `features/` directories.

## 7. Route and feature inventory

### Storefront (`@app/storefront`; customers and the public)

| Route | API |
|---|---|
| `/` featured stores and categories | `GET /v1/stores`, `GET /v1/categories` |
| `/stores`, `/stores/[slug]` | `GET /v1/stores`, `GET /v1/stores/{slug}`, `GET /v1/stores/{slug}/products` |
| `/products?category&store&q`, `/products/[id]` (slug as a cosmetic segment) | `GET /v1/products`, `GET /v1/products/{id}` |
| `/cart` | `GET /v1/cart`, `PUT` and `DELETE /v1/cart/items/...` |
| `/checkout` (quote, confirm, payment) | `POST /v1/checkout/quote`, `POST /v1/checkouts` with `Idempotency-Key`, `POST` and `GET /v1/checkouts/{id}/payment` |
| `/account/orders`, `/account/orders/[id]` (cancel while pending) | `GET /v1/checkouts`, `GET /v1/checkouts/{id}`, `POST /v1/checkouts/{id}/cancel` |
| `/account` profile, password, sessions | Better Auth `update-user`, `change-password`, `list-sessions`, `revoke-session(s)` |
| `/sign-in`, `/sign-up`, `/verify-email`, `/forgot-password`, `/reset-password` | Better Auth email and password, verification and reset |

- Anonymous visitors browse everything. "Add to cart" asks them to sign in
  and then returns them to the product (there is no guest cart).
- Public catalog pages are server-rendered.

### Merchant Dashboard (`@app/merchant`; organization members)

| Route | API | Permission |
|---|---|---|
| `/apply`, `/apply/status` (signed-in non-members) | `POST /v1/merchant-applications`, `GET .../me`, `GET .../me/history` | authenticated |
| `/` organization picker (skipped when there is one) | Better Auth `organization/list` | membership |
| `/o/[organizationId]` overview (store state, low-detail counts from existing lists) | `GET .../store` | store:read |
| `/o/[organizationId]/store` edit and publish | `PATCH .../store`, `POST .../store/publish` | store:update, store:publish (owner) |
| `/o/[organizationId]/products`, `/new`, `/[id]` | `GET`, `POST`, `PATCH .../products`, publish, archive | product:read, product:manage |
| `/o/[organizationId]/inventory`, `/[productId]` with movements and adjustments | inventory routes (`operationId` idempotency) | inventory:read, inventory:adjust |
| `/o/[organizationId]/orders`, `/[orderId]` | `GET .../orders` | order:read |
| `/o/[organizationId]/team` (read-only list) | Better Auth `organization/list-members` | member:read |
| account and auth pages | as in the storefront | |

- **Out of scope until the backend supports them:** invitations (no email),
  image upload (products take image URLs), fulfilment, and customer details
  on orders.

### Platform Admin (`@app/admin`; `admin` and `super_admin`)

| Route | API | Permission |
|---|---|---|
| `/applications`, `/applications/[id]` approve and reject | `/v1/admin/merchant-applications...` | merchantApplication:* |
| `/stores`, `/stores/[id]` suspend and reactivate | `/v1/admin/stores...` | store:inspect, suspend, reactivate |
| `/categories` create, edit, archive | `/v1/admin/categories...` | category:manage |
| `/checkouts`, `/checkouts/[id]` | `/v1/admin/checkouts...` | checkout:list, read |
| `/payments`, `/payments/[id]` reconcile | `/v1/admin/payments...` | payment:list, read, reconcile |
| `/users`, `/users/[id]` list, ban, unban, set role, revoke sessions | Better Auth `admin/*` | user:*, session:* (set-role is super_admin only) |
| sign-in, account | Better Auth | |

- Users without a platform role get a 403 page after signing in.
- Impersonation and user removal are intentionally excluded from the first
  release; they need audit logging the backend does not have.

## 8. Implementation roadmap (focused PRs)

| Stage | Scope |
|---|---|
| **F0 Backend contract prep** (backend PR) | Name every request and response schema (`.meta({ id })`) with no wire change, proved by `oasdiff` and the existing e2e suite; `hasPermission` in `@repo/authz-policy` with parity tests against the API's access control; local `TRUSTED_ORIGINS` for the three app ports |
| **F1 Workspace and tooling** | AGENTS.md update; `packageManager` pin and CI pnpm alignment; `packages/ui` and `packages/api-client` skeletons; frontend CI job; dependency-cruiser rules; physical-direction lint; Vitest, Storybook and Playwright configuration; version pins confirmed |
| **F2 Design system** | KAF-derived tokens (light and dark, AA-checked), fonts, theme, all primitives and composites from section 6, ModalBlock adaptation, Storybook stories with a11y tests |
| **F3 API client** | Orval configuration and generated client, fetch mutator, problem model, query defaults, Better Auth client, server session helper, MSW mocks, generated-client drift check |
| **F4 Storefront foundation and auth** | App, `/api` proxy, shell, sign-up, verification, sign-in, reset, account and sessions; Playwright against a real local API |
| **F5 Storefront catalog and cart** | Stores, categories, products, search, cart |
| **F6 Storefront checkout and orders** | Quote, idempotent checkout, cancel, order history, payment step (disabled state; Stripe test mode behind a flag) |
| **F7 Merchant foundation and onboarding** | App, proxy, AppShell, organization picker, application flow, store profile and publish |
| **F8 Merchant catalog, inventory and orders** | Products, inventory adjustments, orders, team list |
| **F9 Admin foundation and onboarding review** | App, proxy, role gate, applications, stores, categories |
| **F10 Admin commerce and users** | Checkouts, payments and reconciliation, users and sessions |
| **F11 Deployment readiness** (with the postponed infrastructure work) | Frontend images and release pipeline, Caddy hosts, `TRUSTED_ORIGINS`, client-IP propagation, CSP verification; also fixes the v0.9.4 rollback defect (`docs/production/staging-status.md`) |

- F5 and F7 can proceed in parallel after F4.
- Every stage is a single PR through the existing workflow.

## 9. Acceptance criteria and testing per stage

**Applies to every frontend stage**

- `pnpm` format, typecheck, lint, architecture check, unit tests and build
  pass for the affected packages; the backend checklist still passes.
- No physical direction utilities; `lang="en" dir="ltr"`; English copy only.
- axe reports no serious or critical violations on every story and every
  e2e-visited page, in both light and dark themes.
- Keyboard-only completion of each new flow, with visible focus everywhere,
  focus moved to the dialog on open and returned to the trigger on close, and
  Escape closing overlays.
- Layout works at 360 px, 768 px and 1280 px widths, with no horizontal
  scrolling at 360 px.
- No token in browser storage. A test asserts that `document.cookie` cannot
  see the session cookie.

| Stage | Acceptance |
|---|---|
| F0 | `oasdiff` reports no breaking change; `openapi.json` component names are stable; all API suites pass; `hasPermission` matches the API for every role and permission pair |
| F1 | CI runs frontend checks only when frontend paths or the OpenAPI contract change, and backend checks are unchanged; dependency-cruiser rejects ui to api-client, app to app and client to `server-only` imports, tested with fixtures |
| F2 | Every component has stories covering its variants and states; contrast of every text and surface token pair is checked by a unit test (AA: 4.5:1 for text, 3:1 for UI and focus); Vitest covers interactive behavior (dialog focus, menu keyboard navigation) |
| F3 | Generated client compiles and matches the contract; mutator unit tests cover problem parsing, Better Auth error normalization, no retry on mutations or 4xx, and 401 handling |
| F4 | e2e: sign-up, verification through the local mail transport, sign-in, cookie `__Host-` and `HttpOnly` observed, reset revokes sessions, sign-out; CSRF negative test (foreign `Origin` rejected) |
| F5 | e2e: anonymous browse and search, sign-in redirect from add-to-cart and back, cart edits reflect API availability; cursor pagination |
| F6 | e2e: quote to checkout; a repeated submission with the same key returns the same checkout; a quote change forces re-quote; cancel; disabled-payment message; with the simulated provider locally, payment to confirmed |
| F7 | e2e: apply, admin approves (seeded), merchant sees the organization; owner-only publish hidden for admin and member and rejected by the API (403 rendered) |
| F8 | e2e: product create, edit, publish, archive; inventory adjustment retried with the same `operationId` is applied once; member role is read-only |
| F9, F10 | e2e: non-admin gets 403; approve and reject, suspend and reactivate, category lifecycle, reconcile (202) and user ban and unban, each followed by the API state |

**Test layers**

- Vitest and Testing Library for packages and feature components, with MSW
  serving Orval-generated mocks.
- Storybook with `addon-a11y` for the design system.
- Playwright with `@axe-core/playwright` against the real API, PostgreSQL and
  Redis from the existing development Compose stack with seeded data. The
  backend stays the source of truth: no frontend test mocks business rules.

## 10. Required changes to AGENTS.md and CI

**AGENTS.md**

- Replace "Do not introduce `apps/web`, `packages/ui`, `packages/api-client`,
  or Orval unless explicitly requested" with the approved structure from
  section 3.
- **Frontend rules:**
  - the backend is authoritative: no client-side prices, totals, stock or
    permission decisions beyond hiding controls;
  - no tokens in browser storage, and no direct calls to the API origin from
    the browser;
  - mutations never retry automatically;
  - `Idempotency-Key` and `operationId` handling as in section 5;
  - problem handling through the shared model;
  - money only through `MoneyText` and the formatter.
- **UI rules:**
  - English and LTR only, logical properties only;
  - shared UI stays free of business logic;
  - every new component has stories and passes axe.
- **Split verification checklist:** the backend list (unchanged) and a
  frontend list (`pnpm frontend:check` running format, typecheck, lint,
  test and build for apps and packages, `pnpm api-client:check`, and
  `pnpm test:web-e2e`).
- When the API contract changes: regenerate `openapi.json` and the client
  in the same PR.

**CI**

- `ci.yml`:
  - keep the backend job as is;
  - add a **Frontend CI** job: install, format, typecheck, lint, unit tests,
    Storybook build and a11y tests, app builds, generated-client drift.
    Scoping is done inside the job, so required checks never stay pending: a
    first step compares changed paths and exits successfully when no
    frontend or contract path changed;
  - add a **Frontend E2E** job running Playwright against the development
    Compose stack.
- **Contract coupling:** a change to `apps/api/openapi.json` triggers
  generated-client drift and the frontend type checks, so API changes that
  break a frontend fail in the API's PR.
- `architecture:check` scans `apps/*/src` and `packages/*/src` with the new
  rules.
- **Root scripts:** backend scripts stay filtered to `@app/api`; new
  `frontend:*` scripts are filtered to the apps and UI packages.
- Release and deploy workflows are unchanged until F11.

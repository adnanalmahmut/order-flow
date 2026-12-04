# Frontend Progress

Tracks execution of [architecture-plan.md](architecture-plan.md). The
implementation brief of 2026-12-04 approved decisions D1-D7 with these
refinements: the KAF yellow accent stays as an optional semantic token,
authentication is modal-based, applications use feature-based modules, and
F11 is split into local acceptance (F11-A) and deferred cloud deployment
(F11-B).

## Status

| Stage | State | PR | Merge commit |
|---|---|---|---|
| Docs: plan and staging status | Merged | #57 | `bd1655a` |
| F0 Backend contract preparation | Merged | #58 | `c84f654` |
| F1 Workspace, tooling and CI | Merged | #61 (replaces #59) | `3764cb9` |
| F2 Design system | Merged | #60 | `291057c` |
| F3 API client, auth modals, shells | Merged | #62 | `22b9896` |
| F4-F6 Storefront | Merged | #63 | `c7fd1db` |
| F7-F8 Merchant Dashboard | Merged | #65 | `86e399f` |
| Backend: platform admins cannot act on super admins | Merged | #64 | `b5e0004` |
| F9-F10 Platform Admin | Merged | #66 | `f77e108` |
| F11-A Local full-stack acceptance | Merged | #67 | `44b3f51` |
| KAF visual alignment, full-stack E2E CI | Merged | #69 | `36db2a8` |
| F11-B Cloud deployment | Deferred | | |

## Decisions

- Baseline: backend `v0.9.4` (`1b80f6e`).
- Required status check on `main`: `API & Contract CI (Backend)` (strict).
- F0: schemas named with `.meta({ id })`; dereferenced paths identical, so no
  wire change. Client-IP trust needs no API change:
  `HTTP_TRUSTED_PROXY_ADDRESSES` already limits forwarded-header trust to exact
  addresses. The frontend proxies forward `X-Forwarded-For` only when the edge
  token matches.
- F1: pnpm `12.16.1` everywhere (`packageManager`, CI, Docker images). Frontend
  dependencies pinned to the newest stable release at least two weeks old
  (Next.js 16.4.6, React 19.3.1, Tailwind CSS 4.3.5, Storybook 10.6.7). Vitest
  stays on the repository's major 4; `@testing-library/jest-dom` was dropped
  because its non-deprecated release needs Vitest 5.
- Local HTTPS edge: Caddy on `:8443` with `shop`, `merchant` and `admin`
  `.orderflow.localhost` hosts.
- F2: KAF-derived tokens with AA corrections (138 contrast pairs tested in both
  themes), Geist (OFL) fonts, Radix-only primitives, ModalBlock and Dialog
  adaptations, dashboard and storefront shells. Accessibility defects found and
  fixed: Radix dialogs dropped focus to `<body>` when opened from a non-Trigger
  button (now restored to the opener); modal dropdowns hid the page from
  assistive technology (menus are non-modal); popovers needed accessible
  names; card titles broke heading order. Matrix:
  [design-system.md](design-system.md).
- F3, D1 validated against the real Better Auth configuration before
  building on it: sign-up, the emailed verification link (API origin, then a
  302 to the app's callback without setting a cookie), sign-in through the
  proxy (`__Host-`, `HttpOnly`, `Secure`, `SameSite=Lax`, no `Domain`),
  cross-host isolation, password reset and CSRF rejection. No multi-origin
  `baseURL` change is needed: email links target the public API origin and
  redirect to allowlisted app callbacks.
- F3 finding: Better Auth returns the session token in JSON bodies
  (`get-session`, `sign-in`, `list-sessions`). The proxy removes every `token`
  field from `/api/auth` JSON so scripts cannot read it. Consequence:
  per-device session revoke (which takes a token) is not offered; "sign out
  of other devices" is.
- F3 fixes found by the end-to-end tests: the email callback could reopen the
  modal after a fast sign-in (now handled once, with the token removed from
  history synchronously); the shop header broke feature layering (caught by
  the architecture check).
- F4-F6: one storefront PR (catalog, cart, checkout, orders, account), so no
  stage ships a dead "Checkout" link. Bugs the end-to-end tests found and the
  PR fixes: Better Auth's client followed `callbackURL` with a full-page
  redirect after sign-in (sign-in now posts through the API client); the
  account-menu trigger failed WCAG 2.5.3 Label in Name; streamed metadata left
  pages briefly without a `<title>` (metadata now resolves before streaming);
  the cart line was unreadable on phones.
- Idempotency proven end to end: the browser drops the order response after
  the API created the order; the explicit retry sends the same
  `Idempotency-Key` and the customer has exactly one new order.
- Sandbox payments: `pnpm infra:dev:up` with `--profile payments` runs the
  existing payment simulator; tests capture through its control API and the
  storefront sees the order confirm asynchronously.
- Stacked PRs: deleting a merged base branch closes PRs stacked on it (#59
  was replaced by #61). Retarget dependents before deleting a branch.

- Stack recovery (2026-12-04): F2 was squash-merged; F3 was restacked with
  `git rebase --onto main <pre-squash F2 commit>` (tree unchanged), retargeted
  through the REST API (`gh pr edit --base` fails on a deprecated GraphQL
  field), and its PR reopened so CI runs. GitHub showed F2 as conflicting
  although it merged cleanly; closing and reopening the PR recomputed it.
- F7-F8 findings: the stock-decrease message mapped
  `INVENTORY_INSUFFICIENT_STOCK`, which checkout always converts to
  `CHECKOUT_INSUFFICIENT_STOCK`; adjustments fail with
  `INVENTORY_ADJUSTMENT_CONFLICT` (below reserved or above the maximum), now
  mapped. The store profile inputs switched from uncontrolled to controlled
  when the store loaded (React console error), now fixed and guarded by an
  end-to-end console check.
- F7-F8 evidence: 9 merchant end-to-end tests against the real API, including
  reject, reapply, approve, owner workspace, store publish visible on the
  storefront; admin and member roles with the API refusing hidden actions
  (403); an adjustment whose response is dropped is retried with the same
  `operationId` and applied once; cross-tenant denial (UI and API 403).
  Members are added through Better Auth invitations accepted over the API,
  since invitation emails are not delivered.

- Backend finding (#64): Better Auth's admin plugin checks only the caller's
  permissions, so a platform `admin` could ban, edit or sign out a
  `super_admin`. Confirmed against the running API: an admin's `ban-user` on
  the seeded super admin returned 200 and banned it. A `hooks.before` guard
  now refuses targeted admin endpoints on a super admin unless the caller is
  one, and refuses changing one's own role.
- F9-F10: one admin PR (applications, stores, categories, orders, payments
  and reconciliation, users, sessions). Business data uses the generated
  client; users and sessions use the typed Better Auth admin client. The
  console context exposes the administrator's role for `useCan`; the UI
  mirrors the API's super admin rule (no actions on a super admin unless the
  administrator is one, none on oneself).
- End-to-end tests on development servers wait for the page to settle before
  opening dialogs: the first visit to a route compiles it and Fast Refresh
  remounts the page, dropping state set by an early click.

## Capability gaps

Maintained in [capability-gaps.md](capability-gaps.md) once F0 lands.

## F11-A acceptance evidence (2026-12-04)

Stack: API and worker built from `main` (including #64), PostgreSQL 17,
Redis 8, local captured email, payment simulator, Caddy HTTPS edge, and the
three applications from **production builds** (`pnpm frontend:build &&
pnpm web:start`).

- `pnpm test:web-e2e`: 32 tests (3 acceptance, 7 admin, 7 auth, 8 merchant,
  7 storefront). Final run: 31 passed; the one failure was a console 429 from
  the sign-in helper deliberately waiting out Better Auth's rate limit,
  now excluded narrowly. That test passed on rerun.
- `e2e/acceptance.spec.ts`: modal registration and emailed verification,
  merchant application, admin approval, workspace, store publishing, product
  creation and stock, public discovery by a new customer, a cross-store cart,
  checkout, sandbox payment confirmed by the provider, stock reserved while
  pending (5 on hand, 2 reserved) and consumed after confirmation (3 on hand,
  0 reserved), the merchant's part of the order, and the admin order and
  payment (captured, applied). Merchant, admin and customer each run in
  their own browser context. No script, hydration or 5xx errors, no failed
  requests. The only 4xx responses are the API's 404s for "no application
  yet" and "no payment started yet". Also: host-only `__Host-` cookies
  (HttpOnly, Secure, invisible to `document.cookie`) not shared across
  hosts, no previous tenant's data after switching accounts in one tab, and
  keyboard-only navigation with focus moving into and back from the modal.
- Existing suites cover CSRF (foreign `Origin` refused), spoofed
  `X-Forwarded-For`, checkout and stock-adjustment idempotency on explicit
  retry, cross-tenant and cross-customer denial, and role restrictions.
- Repository checklist: format, typecheck, lint, architecture, `db:check`,
  build, unit (490), OpenAPI sync, `audit --prod`, `test:scripts` and
  `frontend:check` pass. Backend integration (139) and e2e (81) pass when run
  without the demo `apps/api/.env` (see the development guide; CI has none).
- Local performance (production builds, no throttling, warm cache): LCP
  60-276 ms, CLS at most 0.027, TTFB at most 64 ms across storefront home,
  listing, search, product and stores; merchant overview and products; admin
  overview and payments.
- Screens at 1280, 820 and 390 px in light and dark themes for the merchant
  and admin applications: no console errors and no horizontal page overflow.

## KAF visual alignment and full-stack E2E CI (#69)

- Storefront home, catalog, cart and account views follow KAF's composition:
  hero band under a floating glass header, ticker, category grid, benefits,
  merchant offer and FAQ, all with live catalog data.
- One `AuthModal` (KAF `AuthModalBlock` layout) and one logo asset
  (`packages/ui/assets/logo.png`, synced into each app) in all three
  applications; `e2e/branding.spec.ts` checks the logo bytes and placements.
- Test isolation: `ORDERFLOW_IGNORE_ENV_FILE=true` makes the API integration
  and E2E suites ignore a developer's `apps/api/.env`.
- `Full-Stack E2E` CI job: `pnpm e2e:stack:up` (Compose services, migrations,
  production builds, API, worker, Caddy edge, seed) then `pnpm test:web-e2e`.
  The Playwright suites pace Better Auth requests (`e2e/support/auth-pacing.ts`)
  instead of raising its limits, and axe audits wait for finite animations to
  settle.
- Visual comparison against KAF in Chromium at desktop (1440 px), tablet and
  mobile (390 px) widths in light and dark: storefront home and header states,
  catalog, cart, account and orders, and the sign-in, sign-up and password
  reset modals in all three applications.

## Deferred: F11-B cloud deployment

Not started, by decision. Requirements carried from
[staging-status.md](../production/staging-status.md): fix the v0.9.4
rollback defect and rehearse deploy and rollback; complete t3.small
acceptance (rolling deployment, full backup and verify, memory under load);
frontend images and release pipeline, Caddy hosts, `TRUSTED_ORIGINS` and the
trusted production proxy addresses; R2 off-site and encrypted logical
backups; Grafana Cloud export; real email delivery; AWS Budgets alerts;
Stripe test-mode card entry once credentials exist. The staging EC2 instance
stays stopped.

## Next step

F0-F11-A and the KAF visual alignment (#69) are merged. F11-B (cloud deployment) waits for an explicit decision
to resume cloud work; start from "Deferred: F11-B cloud deployment" above.

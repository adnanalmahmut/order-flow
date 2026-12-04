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
| F0 Backend contract preparation | In review | #58 | |
| F1 Workspace, tooling and CI | In review | #59 | |
| F2 Design system | In progress | | |
| F3 API client, auth modals, shells | Pending | | |
| F4-F6 Storefront | Pending | | |
| F7-F8 Merchant Dashboard | Pending | | |
| F9-F10 Platform Admin | Pending | | |
| F11-A Local full-stack acceptance | Pending | | |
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

## Capability gaps

Maintained in [capability-gaps.md](capability-gaps.md) once F0 lands.

## Next step

Merge F0 (#58), F1 (#59) and F2, then build the API client, auth modals and shells (F3).

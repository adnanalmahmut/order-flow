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
| Docs: plan and staging status | In progress | | |
| F0 Backend contract preparation | Pending | | |
| F1 Workspace, tooling and CI | Pending | | |
| F2 Design system | Pending | | |
| F3 API client, auth modals, shells | Pending | | |
| F4-F6 Storefront | Pending | | |
| F7-F8 Merchant Dashboard | Pending | | |
| F9-F10 Platform Admin | Pending | | |
| F11-A Local full-stack acceptance | Pending | | |
| F11-B Cloud deployment | Deferred | | |

## Decisions

- Baseline: backend `v0.9.4` (`1b80f6e`).
- Required status check on `main`: `API & Contract CI (Backend)` (strict).

## Capability gaps

Maintained in [capability-gaps.md](capability-gaps.md) once F0 lands.

## Next step

Merge the documentation PR, then start F0.

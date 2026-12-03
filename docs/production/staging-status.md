# Staging Status and Known Issues

Cloud deployment work is paused while the frontend is built. This page records
what must be resolved or verified before the final cloud deployment. Last
updated 2026-12-04.

## Current state

- Release: `v0.9.4` (`1b80f6e`, release run `47166154254`), deployed with the
  rolling strategy; all four application services run the same image.
- Instance: the existing staging EC2 instance, **stopped** on 2026-12-04 (not
  terminated; termination protection on; the encrypted 30 GiB gp3 root volume
  with all data, backups and configuration is retained).
- Instance type: `t3.small` (2 vCPU, 2 GiB) with Standard CPU credits. The
  account's Free plan only allows free-tier-eligible types, so `t3.medium` is
  not available; `m7i-flex.large` remains the fallback.
- DNS: the A record still points to an earlier address. The public IPv4 changes
  on every start, so the record must be updated after the next start.
- Backups at the time of stopping: pgBackRest repository 1 status `ok`,
  `check` passed, last full backup `20261203-165037F`, no WAL pending.

## Known issues

### Rollback to a release older than v0.9.4 fails (must fix before final deployment)

The v0.9.4 controller runs the public HTTPS readiness helper from the release
checkout (`$root/infra/production/deploy/wait-for-https.sh`). `rollback` first
checks out the previous release, so when that release predates v0.9.4 the
helper is missing and the probe fails after `api-1` has been replaced. A manual
rollback stops at the first failure, which leaves `api-1` on the previous
release and the others on the current one. Both releases share the same schema,
so service continued (0 of 145 public requests failed), and a forward
`deploy` of v0.9.4 restored a consistent state.

Required fix: the controller must not execute code from the release checkout
(only Compose files are read from it). Inline the bounded HTTPS wait into
`deploy.sh` and add a regression test asserting that the controller references
no executable file under `$root`. Then rehearse `deploy` and `rollback` across
two releases that both contain the fix.

## Incomplete t3.small acceptance

Completed on 2026-12-04, with the CPU credit balance near zero (worst case):

- Resize preserved data: per-table row counts and the migration ledger
  (17 of 17) are unchanged; all nine services became healthy; no container
  restarts or OOM kills.
- Representative public workload (4 clients, 180 s, catalog, health and
  authenticated routes): 2,598 requests, no 5xx and no timeouts; 429 responses
  came from the per-IP rate limiter.
- Rolling replacement of `api-1` in both directions under public traffic:
  0 failed requests.
- Resource samples (2 s, 10 minutes): minimum MemAvailable 820 MiB of 1.86 GiB,
  average host CPU 17.4% and peak 69.6% of 2 vCPU, average steal 13.2% (CPU
  credit throttling). Idle CPU is about 13.5% against the 20% baseline, so
  credits accrue only about 8 per hour.

Not yet done, required before accepting t3.small:

- A full rolling deployment of all four services (blocked by the rollback
  defect above; a redeploy of the same release replaces nothing).
- A full backup and `verify` on t3.small, with peak memory measured.
- Measurements after enabling R2 off-site backups, logical backups and Grafana
  Cloud export, including CPUCreditBalance from CloudWatch over at least a day.
- Session persistence across a restart with a real session (needs the real
  email verification below; no database edits).

If any of these fails or the credit balance trends to zero, return to
`m7i-flex.large` (allowed on the Free plan).

## Postponed operational integrations

- Cloudflare R2 off-site repository (`compose.r2.yaml`): bucket, account ID
  and bucket-scoped S3 keys from the operator.
- Encrypted logical backups: the operator's age public recipient.
- Grafana Cloud export through the existing collector: OTLP endpoint, instance
  ID and token; host node exporter restricted to the Compose network.
- Real email verification and password reset with an operator-authorized
  address.
- AWS Budgets alerts (actual and forecast) to an operator-chosen address,
  without changing the account plan.
- Final acceptance report, then 24/7 operation.

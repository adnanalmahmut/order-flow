# ADR 0025: Infrastructure Chaos Verification, Isolated Redis Domains, and Load-Balancer Semantics

- **Status:** Accepted
- **Date:** 2026-12-02

## Context

Infrastructure chaos verification requires testing single and total API process losses behind Nginx, graceful and abrupt worker crashes, independent application vs queue Redis failure domains, PostgreSQL restart/pool exhaustion/SERIALIZABLE retries, and messaging poison-message and DLQ replay behavior. Two topology and proxy behaviors required explicit design choices:

1. The base performance Compose stack shares `perf-redis` for both application security/throttling (`REDIS_URL`) and BullMQ transport (`QUEUE_REDIS_URL`), preventing independent failure injection into one Redis domain without affecting the other.
2. In front of multi-replica API processes, default Nginx retry behavior (`proxy_next_upstream`) could silently replay unsafe `POST` mutations during process crashes, while mismatched upstream keepalive timeouts (`keepalive` idle window >= backend `keepAliveTimeout`) or high `proxy_connect_timeout` can prolong connection hangs or expose half-closed socket races.

## Decision

1. **Separated Redis Domains in `infra/compose/compose.reliability.yaml`:**
   - Add an isolated `perf-queue-redis` container (append-only persistence, `noeviction`) enabled when `PERF_RELIABILITY=true`, wiring `QUEUE_REDIS_URL` on `perf-api` and `perf-worker` to `perf-queue-redis:6379` while `REDIS_URL` remains on `perf-redis:6379`.
   - Maintain strict isolation and identity checks before destructive queue `FLUSHDB` experiments.
2. **Fail-Safe Nginx Upstream Configuration (`infra/performance/nginx/nginx.conf`):**
   - Set `proxy_next_upstream off;` so Nginx does not silently replay unsafe requests across backends.
   - Use passive health monitoring (`max_fails=1 fail_timeout=5s`), `proxy_connect_timeout 2s;`, and explicit upstream `keepalive_timeout 50s;` (shorter than Node `server.keepAliveTimeout = 65_000`) to avoid half-closed keepalive races and bound dead-peer detection.
3. **Combined Compose Campaign + Multi-Process Integration Tests (`run-infra-chaos.mjs`, `infrastructure-chaos.integration.spec.ts`):**
   - Cover all 10 Compose chaos experiments across API replicas, worker replicas, dual Redis domains, and PostgreSQL volume-preserved restarts.
   - Cover deterministic fail-closed Redis outages, compiled worker SIGTERM graceful completion, relay/ACK crash and stale CAS boundaries, pool exhaustion and `pg_terminate_backend` recovery, bounded `SERIALIZABLE` retries, poison-message isolation, and `review_required` preservation across DLQ replay in `infrastructure-chaos.integration.spec.ts`.

## Consequences

- Clients experience transient `502`/`504` on killed API replicas rather than hidden proxy replays; safe recovery for checkout creation relies on client retries with a stable `Idempotency-Key`.
- Queue Redis loss or flush does not cause data loss because PostgreSQL outbox/reconciliation state reconstructs all pending work once queue Redis or workers return.
- Application Redis loss keeps `/api/health/live` at `200`, turns `/api/health/ready` to `503`, and fails closed on throttled and authentication routes without impacting queue workers on `perf-queue-redis`.

# Local Infrastructure (Docker Compose)

Local development services for PostgreSQL 17 and Redis 8.

## Services

| Service | Image | Host Binding | Volume | Healthcheck |
| --- | --- | --- | --- | --- |
| `postgres` | `postgres:17-alpine` | `127.0.0.1:${POSTGRES_PORT:-5432}` | `postgres-data` | `pg_isready` |
| `redis` | `redis:8-alpine` | `127.0.0.1:${REDIS_PORT:-6379}` | `redis-data` | `redis-cli ping` |

## Setup

```bash
cp infra/compose/.env.development.example infra/compose/.env.development
pnpm infra:dev:up
```

The default credentials match `apps/api/.env.example`.

## Commands

| Task | Command |
| --- | --- |
| Start stack | `pnpm infra:dev:up` |
| Stop stack | `pnpm infra:dev:down` |
| Service status | `pnpm infra:dev:ps` |
| Service logs | `pnpm infra:dev:logs` |
| Validate compose config | `pnpm infra:dev:config` |
| Reset volumes | `pnpm infra:dev:reset` |
| PostgreSQL readiness | `pnpm db:dev:ready` |
| PostgreSQL shell | `pnpm db:dev:shell` |

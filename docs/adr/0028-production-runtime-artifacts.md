# ADR 0028 — Production runtime artifacts

## Decision

Use one digest-addressed application image with API, worker and operator
commands, and a separate one-shot migrator built from the same commit.
Build with the pinned Node and pnpm versions and install only frozen
production dependencies into the runtime stages. Match the OCI version
to the telemetry resource version. Run both images under Tini as UID 1000.

Apply SQL migrations with the locked Drizzle ORM already used by the API.
Hold a PostgreSQL session advisory lock across migration journal reads and
writes, then release the lock by closing the connection. Provide the
migration role its own connection string.

## Consequences

The deployment supplies transport credentials and configuration at runtime.
The production build omits the simulated payment gateway and developer
tooling. Performance and chaos workflows retain their isolated image
and separate tooling.

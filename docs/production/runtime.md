# Runtime images and environment

The `application` target in [the production Dockerfile](../../infra/production/docker/Dockerfile)
builds the API and worker from the same commit. Its command is `api` by
default. Pass `worker` for the background runtime or `operator` followed by
a messaging CLI command. The `migrator` target uses the matching Drizzle ORM
and SQL migrations. Supply its database URL through `MIGRATION_DATABASE_URL_FILE`
using a dedicated migration identity and run it once per deployment.

Both images run as UID and GID 1000 under Tini. Use a read-only root
filesystem and mount a writable 32 MiB `/tmp` tmpfs with `nosuid,nodev,noexec`.
With default settings, allow at least 25 seconds before sending SIGKILL
so the applications can use their 15-second graceful shutdown deadlines.
Increase the container grace period if raising the worker timeout.

The Dockerfile pins Node 26.13.1 and Alpine 3.24.4 by digest and pnpm
to 10.34.9. [Production Runtime CI](../../.github/workflows/production-runtime.yml)
records BuildKit image metadata and uploads an SPDX SBOM and vulnerability
report for each target. Build arguments identify the source repository,
commit, version and build. Use public identifiers for these arguments.
The build sets the OpenTelemetry `service.version` to the OCI version.

Use the [production](../../infra/production/.env.production.example)
or [staging](../../infra/production/.env.staging.example) configuration
as a reference. Generate separate Better Auth secrets with
`openssl rand -hex 32` and mount them with the other
[deployment secrets](secrets.md).
Set the HTTPS API URL and only the HTTPS origins that may call the service.
Session cookies use the `__Host-` prefix, Secure, and a host-only scope.
Use separate endpoints for application Redis and queue Redis.

Select Resend with a verified sender or SES with a suitable AWS identity.
Use `PAYMENTS_PROVIDER=disabled` for initial deployment. Enable
`stripe_test` only after supplying and verifying the test account ID,
test API key, and signed webhook configuration. Set `OTEL_SDK_DISABLED`
explicitly and configure the collector endpoint when enabled. Keep
`DOCS_ENABLED=false` and `LOG_PRETTY=false` for public deployment.

The [runtime rehearsal](../../infra/production/test/smoke-runtime.sh) uses
local disposable PostgreSQL and two Redis databases on a private Docker
network. It verifies sign-up, email verification and password reset through
the Resend transport using a test-only fetch stub. See the
[provider checks](integrations.md) for live service prerequisites.

# Order Flow

TypeScript ESM monorepo built with pnpm workspaces and NestJS.

## Structure

- `apps/api` (`@app/api`): NestJS ESM API application
- `packages/*`: Shared workspace packages (added incrementally)

## Requirements

- Node.js `26.13.1` (see `.nvmrc`)
- `pnpm`

## Common Scripts

```bash
pnpm install
pnpm dev:api
pnpm typecheck
pnpm lint
pnpm format:check
pnpm test
pnpm test:e2e
pnpm build
```

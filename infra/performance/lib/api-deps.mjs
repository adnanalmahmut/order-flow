import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { REPO_ROOT } from './env.mjs';

const apiRequire = createRequire(resolve(REPO_ROOT, 'apps/api/package.json'));

export async function loadApiDependencies() {
  const pgModule = await import(pathToFileURL(apiRequire.resolve('pg')).href);
  const Pool = pgModule.Pool ?? pgModule.default?.Pool;
  const ioredisModule = await import(
    pathToFileURL(apiRequire.resolve('ioredis')).href
  );
  const Redis = ioredisModule.Redis ?? ioredisModule.default;
  const betterAuthCrypto = await import(
    pathToFileURL(apiRequire.resolve('better-auth/crypto')).href
  );

  if (!Pool || !Redis || typeof betterAuthCrypto.hashPassword !== 'function') {
    throw new Error('Failed to load workspace dependencies from apps/api');
  }

  return {
    Pool,
    Redis,
    hashPassword: betterAuthCrypto.hashPassword,
  };
}

import { resolve } from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { startContainers, stopContainers } from './containers.js';

export default async function setup() {
  const { databaseUrl, redisUrl } = await startContainers();

  const pool = new Pool({ connectionString: databaseUrl });
  try {
    await migrate(drizzle({ client: pool }), {
      migrationsFolder: resolve('drizzle'),
    });
  } finally {
    await pool.end();
  }

  process.env.DATABASE_URL = databaseUrl;
  process.env.REDIS_URL = redisUrl;
  process.env.TRUSTED_ORIGINS ??= 'http://localhost:3000';

  return async () => {
    await stopContainers();
  };
}

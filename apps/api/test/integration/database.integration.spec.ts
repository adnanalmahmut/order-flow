import { getDrizzleToken } from '@nestjs/drizzle';
import { Test } from '@nestjs/testing';
import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AppModule } from '../../src/app.module.js';
import { POSTGRES_POOL } from '../../src/infrastructure/database/database.constants.js';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import { serializable } from '../../src/infrastructure/database/serializable.js';

function firstRow<T>(result: unknown): T | undefined {
  if (
    result &&
    typeof result === 'object' &&
    'rows' in result &&
    Array.isArray(result.rows)
  ) {
    return result.rows[0] as T | undefined;
  }
  return undefined;
}

describe('Database Infrastructure (Integration)', () => {
  let pool: Pool;
  let db: Database;
  let closeModule: () => Promise<void>;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    pool = moduleRef.get<Pool>(POSTGRES_POOL);
    db = moduleRef.get<Database>(getDrizzleToken());
    closeModule = async () => {
      await moduleRef.close();
    };
  });

  afterAll(async () => {
    if (closeModule) {
      await closeModule();
    }
  });

  it('connects to PostgreSQL via the pool and executes queries with Drizzle', async () => {
    const poolResult = await pool.query<{ ok: number }>('SELECT 1 AS ok');
    expect(poolResult.rows[0]).toEqual({ ok: 1 });

    const drizzleResult = await db.execute(sql`SELECT 1 AS ok`);
    expect(firstRow<{ ok: number }>(drizzleResult)).toEqual({ ok: 1 });
  });

  it('executes serializable transactions against PostgreSQL', async () => {
    const result = await serializable(db, async (tx) => {
      const isolation = await tx.execute(sql`SHOW transaction_isolation`);
      return firstRow<{ transaction_isolation: string }>(isolation);
    });

    expect(result).toEqual({ transaction_isolation: 'serializable' });
  });
});

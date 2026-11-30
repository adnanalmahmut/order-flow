import { ConflictException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { Database } from './database.types.js';
import { serializable } from './serializable.js';

describe('serializable', () => {
  it('retries on 40001 and 40P01 and succeeds within 3 attempts', async () => {
    const transaction = vi
      .fn()
      .mockRejectedValueOnce({ code: '40001' })
      .mockRejectedValueOnce({ cause: { code: '40P01' } })
      .mockResolvedValueOnce('ok');

    const db = { transaction } as unknown as Database;

    await expect(serializable(db, async () => 'ok')).resolves.toBe('ok');
    expect(transaction).toHaveBeenCalledTimes(3);
  });

  it('throws ConflictException after 3 failed serialization attempts', async () => {
    const transaction = vi.fn().mockRejectedValue({ code: '40001' });
    const db = { transaction } as unknown as Database;

    await expect(serializable(db, async () => 'never')).rejects.toThrow(
      ConflictException,
    );
    expect(transaction).toHaveBeenCalledTimes(3);
  });

  it('rethrows non-retryable errors immediately', async () => {
    const boom = new Error('constraint violation');
    const transaction = vi.fn().mockRejectedValue(boom);
    const db = { transaction } as unknown as Database;

    await expect(serializable(db, async () => 'never')).rejects.toThrow(boom);
    expect(transaction).toHaveBeenCalledTimes(1);
  });
});

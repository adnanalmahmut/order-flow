import { createHash } from 'node:crypto';
import { replayKey, replayMetric, replayWords } from '../k6/lib/replay.js';

export async function verifyReplay(pool, { runId, manifest, metrics }) {
  const keys = Array.from({ length: 15 }, (_, slot) =>
    replayKey(
      createHash('sha256')
        .update(runId + ':' + slot)
        .digest('hex'),
    ),
  );
  const { rows } = await pool.query(
    'SELECT c.id, c.customer_user_id, c.idempotency_key, r.product_id, r.reserved_quantity, r.status FROM checkouts c LEFT JOIN inventory_reservations r ON r.checkout_id = c.id WHERE c.idempotency_key = ANY($1::uuid[])',
    [keys],
  );
  const failures = [];
  for (const [slot, key] of keys.entries()) {
    const matches = rows.filter((row) => row.idempotency_key === key);
    const row = matches[0];
    if (
      matches.length !== 1 ||
      row.customer_user_id !== manifest.customers[slot]?.userId ||
      row.product_id !==
        manifest.products[slot % manifest.products.length]?.id ||
      row.reserved_quantity !== 1 ||
      row.status !== 'held'
    ) {
      failures.push(
        'replay case ' + slot + ' expected one checkout and one held unit',
      );
      continue;
    }
    const match = replayWords(row.id).every((value, word) => {
      const sample = metrics?.[replayMetric(slot, word)]?.values;
      return sample?.min === value && sample.max === value;
    });
    if (!match)
      failures.push(
        'replay case ' +
          slot +
          ' response IDs missing or different from database',
      );
  }
  return failures;
}

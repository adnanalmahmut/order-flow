import { expect, it } from 'vitest';
import { checkUpgrade } from '../support/upgrade-database.js';

const EVENT_ID = '00000000-0000-4000-8000-0000000000e1';
const AGGREGATE_ID = '00000000-0000-4000-8000-0000000000a1';

it('adds nullable, format-checked trace columns without touching existing outbox events', async () => {
  await checkUpgrade(
    'outbox_trace_context_upgrade',
    '20261201215259_outbox_trace_context',
    async (pool) => {
      await pool.query(
        `INSERT INTO outbox_events (id, event_type, aggregate_type, aggregate_id, payload, correlation_id, causation_id)
         VALUES ($1, 'checkout.cancelled.v1', 'checkout', $2, '{"checkoutId":"x"}'::jsonb, 'corr-1', NULL)`,
        [EVENT_ID, AGGREGATE_ID],
      );
    },
    async (pool) => {
      const { rows } = await pool.query(
        `SELECT payload, correlation_id, traceparent, tracestate FROM outbox_events WHERE id = $1`,
        [EVENT_ID],
      );
      // No fabricated trace context is backfilled.
      expect(rows[0]).toEqual({
        payload: { checkoutId: 'x' },
        correlation_id: 'corr-1',
        traceparent: null,
        tracestate: null,
      });

      const insert = (traceparent: string | null, tracestate: string | null) =>
        pool.query(
          `INSERT INTO outbox_events (id, event_type, aggregate_type, aggregate_id, payload, traceparent, tracestate)
           VALUES (gen_random_uuid(), 'checkout.cancelled.v1', 'checkout', $1, '{}'::jsonb, $2, $3)`,
          [AGGREGATE_ID, traceparent, tracestate],
        );
      const valid = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
      await expect(insert(valid, 'vendor=1')).resolves.toBeDefined();
      await expect(insert('not-a-traceparent', null)).rejects.toMatchObject({
        code: '23514',
      });
      await expect(insert(null, 'orphan=1')).rejects.toMatchObject({
        code: '23514',
      });
      await expect(insert(valid, 'x'.repeat(513))).rejects.toMatchObject({
        code: '23514',
      });

      // Outbox events stay immutable, including the new columns.
      await expect(
        pool.query(`UPDATE outbox_events SET traceparent = $2 WHERE id = $1`, [
          EVENT_ID,
          valid,
        ]),
      ).rejects.toMatchObject({ code: '23514' });
    },
  );
});

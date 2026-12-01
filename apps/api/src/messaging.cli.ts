import { NestFactory } from '@nestjs/core';
import type { Pool } from 'pg';
import { POSTGRES_POOL } from './infrastructure/database/database.constants.js';
import { MessagingFacade } from './modules/messaging/messaging.facade.js';
import { WorkerModule } from './worker.module.js';

function getFlagValue(
  args: readonly string[],
  flag: string,
): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1 || index + 1 >= args.length) {
    return undefined;
  }
  return args[index + 1];
}

async function readCount(pool: Pool, query: string): Promise<number> {
  const result = await pool.query<{ count?: number | string }>(query);
  return Number(result.rows[0]?.count ?? 0);
}

async function runCli(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (
    command !== 'dlq:list' &&
    command !== 'dlq:replay' &&
    command !== 'worker:status'
  ) {
    console.error(
      'Usage: node dist/messaging.cli.js <worker:status | dlq:list [--limit N] | dlq:replay --delivery-id <uuid> --reason "<text>" [--actor "<name>"]>',
    );
    process.exitCode = 1;
    return;
  }

  // CLI commands run one-shot queries/mutations without starting queue consumers or emitting logs to stdout.
  process.env.WORKER_CONSUMERS_ENABLED = 'false';
  process.env.LOG_LEVEL = 'silent';
  process.env.LOG_PRETTY = 'false';

  const app = await NestFactory.createApplicationContext(WorkerModule, {
    logger: false,
  });

  try {
    const messaging = app.get(MessagingFacade);

    if (command === 'worker:status') {
      const pool = app.get<Pool>(POSTGRES_POOL);
      const [
        outbox,
        dueCheckouts,
        pendingEvents,
        dueOperations,
        duePayments,
        dueRefunds,
        dueVerifications,
      ] = await Promise.all([
        messaging.getDiagnosticsSummary(),
        readCount(
          pool,
          `SELECT count(*)::int AS count FROM checkouts WHERE status = 'pending_payment' AND reservation_expires_at <= clock_timestamp()`,
        ),
        readCount(
          pool,
          `SELECT count(*)::int AS count FROM payment_provider_events WHERE processing_status IN ('received', 'failed') AND (next_attempt_at IS NULL OR next_attempt_at <= clock_timestamp())`,
        ),
        readCount(
          pool,
          `SELECT count(*)::int AS count FROM payment_gateway_operations WHERE (status IN ('pending', 'uncertain') AND (next_attempt_at IS NULL OR next_attempt_at <= clock_timestamp())) OR (status = 'in_progress' AND claim_until <= clock_timestamp())`,
        ),
        readCount(
          pool,
          `SELECT count(*)::int AS count FROM payments WHERE review_required = false AND collection_status IN ('provisioning', 'awaiting_payment', 'requires_action', 'processing') AND (next_reconcile_at IS NULL OR next_reconcile_at <= clock_timestamp())`,
        ),
        readCount(
          pool,
          `SELECT count(*)::int AS count FROM payment_refunds pr JOIN payments p ON p.id = pr.payment_id WHERE pr.status IN ('requested', 'processing', 'failed') AND pr.provider_refund_id IS NOT NULL AND p.review_required = false AND (p.next_reconcile_at IS NULL OR p.next_reconcile_at <= clock_timestamp())`,
        ),
        readCount(
          pool,
          `SELECT count(*)::int AS count FROM payments WHERE verification_status = 'queued' AND (verification_due_at IS NULL OR verification_due_at <= clock_timestamp())`,
        ),
      ]);

      console.log(
        JSON.stringify(
          {
            outbox,
            dueCheckouts,
            duePaymentWork: {
              pendingEvents,
              dueOperations,
              duePayments,
              dueRefunds,
              dueVerifications,
            },
          },
          null,
          2,
        ),
      );
      return;
    }

    if (command === 'dlq:list') {
      const limitRaw = getFlagValue(rest, '--limit');
      const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 50;
      const items = await messaging.listDeadLetters(
        Number.isNaN(limit) ? 50 : Math.max(1, Math.min(limit, 200)),
      );
      const summary = await messaging.getDiagnosticsSummary();
      console.log(JSON.stringify({ summary, deadLetters: items }, null, 2));
      return;
    }

    const deliveryId = getFlagValue(rest, '--delivery-id');
    const reason = getFlagValue(rest, '--reason');
    const actor = getFlagValue(rest, '--actor') ?? 'operator-cli';

    if (!deliveryId || !reason) {
      throw new Error(
        'dlq:replay requires --delivery-id <uuid> and --reason "<text>"',
      );
    }

    const result = await messaging.replayDeadLetterById({
      deliveryId,
      actor,
      reason,
    });
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await app.close();
  }
}

await runCli();

import { NestFactory } from '@nestjs/core';
import { DeadLetterService } from './modules/messaging/dead-letter.service.js';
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

async function runCli(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (command !== 'dlq:list' && command !== 'dlq:replay') {
    console.error(
      'Usage: node dist/messaging.cli.js <dlq:list [--limit N] | dlq:replay --delivery-id <uuid> --reason "<text>" [--actor "<name>"]>',
    );
    process.exitCode = 1;
    return;
  }

  const app = await NestFactory.createApplicationContext(WorkerModule, {
    logger: ['error', 'warn'],
  });

  try {
    const deadLetters = app.get(DeadLetterService);
    const messaging = app.get(MessagingFacade);

    if (command === 'dlq:list') {
      const limitRaw = getFlagValue(rest, '--limit');
      const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 50;
      const items = await deadLetters.listDeadLetters(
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

    const result = await deadLetters.replayDeadLetterById({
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

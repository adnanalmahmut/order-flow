import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { RedisToken } from '@nestjs-redis/client';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';

import { AppModule } from '../app.module.js';
import { configureApp } from '../app.setup.js';
import { ApiExpressAdapter } from '../common/http/api-express.adapter.js';
import { POSTGRES_POOL } from '../infrastructure/database/database.constants.js';
import { QueueProducerService } from '../infrastructure/queue/queue-producer.service.js';
import { createOpenApiDocument } from './openapi.document.js';

async function exportOpenApi(): Promise<void> {
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  })
    .overrideProvider(POSTGRES_POOL)
    .useValue({
      on: () => undefined,
      off: () => undefined,
      end: () => Promise.resolve(),
    })
    .overrideProvider(RedisToken())
    .useValue({
      close: () => Promise.resolve(),
    })
    .overrideProvider(QueueProducerService)
    .useValue({
      close: () => Promise.resolve(),
    })
    .compile();

  const app = moduleRef.createNestApplication<NestExpressApplication>(
    new ApiExpressAdapter(),
    {
      logger: ['error', 'warn'],
      bodyParser: false,
    },
  );

  await configureApp(app, {
    disableDocs: true,
    disableSwagger: true,
    disableLogger: true,
  });

  const document = await createOpenApiDocument(app);
  const outputPath = resolve(process.cwd(), 'openapi.json');

  writeFileSync(outputPath, `${JSON.stringify(document, null, 2)}\n`, 'utf-8');
  console.log(`[OpenAPI] Schema successfully exported to: ${outputPath}`);

  await app.close();
}

await exportOpenApi();

import type { Type } from '@nestjs/common';
import { InMemoryMailTransport, MailTransport } from '@nestjs/mail';
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  Test,
  type TestingModule,
  type TestingModuleBuilder,
} from '@nestjs/testing';

import { AppModule } from '../../src/app.module.js';
import { configureApp, type ConfigureAppOptions } from '../../src/app.setup.js';
import { ApiExpressAdapter } from '../../src/common/http/api-express.adapter.js';

export interface CreateTestAppConfig {
  options?: ConfigureAppOptions;
  extraControllers?: Array<Type<unknown>>;
  customizeBuilder?: (builder: TestingModuleBuilder) => TestingModuleBuilder;
}

export interface TestAppContext {
  app: NestExpressApplication;
  moduleRef: TestingModule;
  mailbox: InMemoryMailTransport;
  close: () => Promise<void>;
}

/**
 * Creates a NestJS test app configured with the same global settings as main.ts.
 */
export async function createTestApp(
  config: CreateTestAppConfig = {},
): Promise<TestAppContext> {
  const mailbox = new InMemoryMailTransport();
  let builder = Test.createTestingModule({
    imports: [AppModule],
    controllers: config.extraControllers ?? [],
  })
    .overrideProvider(MailTransport)
    .useValue(mailbox);

  if (config.customizeBuilder) {
    builder = config.customizeBuilder(builder);
  }

  const moduleRef = await builder.compile();

  const app = moduleRef.createNestApplication<NestExpressApplication>(
    new ApiExpressAdapter(),
    {
      bufferLogs: true,
      bodyParser: false,
    },
  );

  await configureApp(app, config.options);
  await app.init();

  return {
    app,
    moduleRef,
    mailbox,
    close: async () => {
      await app.close();
    },
  };
}

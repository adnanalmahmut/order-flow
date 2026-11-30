import type { Type } from '@nestjs/common';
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
  close: () => Promise<void>;
}

/**
 * Creates a NestJS test app configured with the same global settings as main.ts.
 */
export async function createTestApp(
  config: CreateTestAppConfig = {},
): Promise<TestAppContext> {
  let builder = Test.createTestingModule({
    imports: [AppModule],
    controllers: config.extraControllers ?? [],
  });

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
    close: async () => {
      await app.close();
    },
  };
}

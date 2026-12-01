import type { ConfigType } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';
import { configureApp } from './app.setup.js';
import { ApiExpressAdapter } from './common/http/api-express.adapter.js';
import { configs } from './config/index.js';

const { appConfig } = configs;

export async function bootstrapApi(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(
    AppModule,
    new ApiExpressAdapter(),
    {
      bufferLogs: true,
      bodyParser: false,
    },
  );

  await configureApp(app);

  const appConf = app.get<ConfigType<typeof appConfig>>(appConfig.KEY);
  app.enableShutdownHooks();
  await app.listen(appConf.port);
}

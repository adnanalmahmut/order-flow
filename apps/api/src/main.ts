import type { ConfigType } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';
import { configs } from './config/index.js';

const { appConfig } = configs;

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  const appConf = app.get<ConfigType<typeof appConfig>>(appConfig.KEY);

  app.enableShutdownHooks();
  await app.listen(appConf.port);
}

await bootstrap();

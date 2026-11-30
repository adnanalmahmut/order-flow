import { Module } from '@nestjs/common';
import { ConfigModule, type ConfigType } from '@nestjs/config';
import { MailModule } from '@nestjs/mail';
import mailConfig from '../../config/mail.config.js';
import { AuthMailService } from './auth-mail.service.js';
import { createMailTransport } from './mail-transport.factory.js';

@Module({
  imports: [
    MailModule.forRootAsync({
      imports: [ConfigModule.forFeature(mailConfig)],
      inject: [mailConfig.KEY],
      useFactory: (config: ConfigType<typeof mailConfig>) => ({
        from: config.from,
        transport: createMailTransport(config),
      }),
    }),
  ],
  providers: [AuthMailService],
  exports: [MailModule, AuthMailService],
})
export class MailInfrastructureModule {}

import { defaultProvider } from '@aws-sdk/credential-provider-node';
import type { ConfigType } from '@nestjs/config';
import {
  FileMailTransport,
  ResendTransport,
  SesTransport,
  type MailTransport,
} from '@nestjs/mail';
import mailConfig from '../../config/mail.config.js';

export function createMailTransport(
  config: ConfigType<typeof mailConfig>,
): MailTransport {
  switch (config.transport) {
    case 'local':
      return new FileMailTransport({
        directory: config.directory,
        log: false,
      });

    case 'resend':
      return new ResendTransport({ apiKey: config.resendApiKey });

    case 'ses':
      return new SesTransport({
        region: config.region,
        credentials: defaultProvider(),
      });
  }
}

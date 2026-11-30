import { InMemoryMailTransport, MailTransport } from '@nestjs/mail';
import { Test } from '@nestjs/testing';
import { expect, it } from 'vitest';
import { AuthMailService } from '../auth-mail.service.js';
import { MailInfrastructureModule } from '../mail.module.js';

it('renders escaped verification and recovery messages with intact action links', async () => {
  const mailbox = new InMemoryMailTransport();
  const module = await Test.createTestingModule({
    imports: [MailInfrastructureModule],
  })
    .overrideProvider(MailTransport)
    .useValue(mailbox)
    .compile();
  try {
    const mail = module.get(AuthMailService);
    const user = {
      name: '<img src=x onerror=alert(1)>',
      email: 'user@example.com',
    };
    await mail.sendVerificationEmail({
      user,
      url: 'http://localhost:4000/api/auth/verify-email?token=test-placeholder&callbackURL=http%3A%2F%2Flocalhost%3A3000',
    });
    await mail.sendPasswordResetEmail({
      user,
      url: 'http://localhost:4000/api/auth/reset-password/test-placeholder?callbackURL=http%3A%2F%2Flocalhost%3A3000',
    });
    expect(mailbox.mails).toHaveLength(2);
    for (const message of mailbox.mails) {
      expect(message.html?.includes('<img')).toBe(false);
      expect(message.html?.includes('&lt;img')).toBe(true);
      expect(message.text?.includes('http://localhost:4000/api/auth/')).toBe(
        true,
      );
      expect(message.link('/api/auth/').host).toBe('localhost:4000');
    }
  } finally {
    await module.close();
  }
});

import { mkdtemp, readdir, readFile, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConfigType } from '@nestjs/config';
import {
  InMemoryMailTransport,
  MailProviderError,
  MailTransport,
} from '@nestjs/mail';
import { Test } from '@nestjs/testing';
import { afterEach, expect, it, vi } from 'vitest';
import mailConfig from '../../../config/mail.config.js';
import { AuthMailService } from '../auth-mail.service.js';
import { MailInfrastructureModule } from '../mail.module.js';

const message = {
  user: { email: 'user@example.com', name: 'User' },
  url: 'https://api.example.com/api/auth/verify-email?token=test-placeholder',
};

async function configuredModule(config: ConfigType<typeof mailConfig>) {
  return Test.createTestingModule({ imports: [MailInfrastructureModule] })
    .overrideProvider(mailConfig.KEY)
    .useValue(config)
    .compile();
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('delivers through Resend when selected', async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValue(Response.json({ id: 'test-message' }));
  vi.stubGlobal('fetch', fetch);
  const module = await configuredModule({
    transport: 'resend',
    from: 'accounts@example.com',
    resendApiKey: 'test-placeholder-key',
  });
  try {
    await module.get(AuthMailService).sendVerificationEmail(message);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, options] = fetch.mock.calls[0]!;
    expect(url).toBe('https://api.resend.com/emails');
    if (typeof options?.body !== 'string') {
      throw new Error('Expected JSON request body');
    }
    const body = JSON.parse(options.body);
    expect(body.subject).toBe('Verify your email address');
    expect(body.to).toEqual(['User <user@example.com>']);
    expect(new Headers(options?.headers).has('authorization')).toBe(true);
  } finally {
    await module.close();
  }
});

it('delivers through SES in the configured region using AWS credentials', async () => {
  vi.stubEnv('AWS_ACCESS_KEY_ID', 'test-placeholder-access-key');
  vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'test-placeholder-secret-key');
  vi.stubEnv('AWS_PROFILE', undefined);
  vi.stubEnv('AWS_SESSION_TOKEN', undefined);
  vi.stubEnv('AWS_EC2_METADATA_DISABLED', 'true');
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValue(Response.json({ MessageId: 'test-message' }));
  vi.stubGlobal('fetch', fetch);
  const module = await configuredModule({
    transport: 'ses',
    from: 'accounts@example.com',
    region: 'eu-west-1',
  });
  try {
    await module.get(AuthMailService).sendPasswordResetEmail(message);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, options] = fetch.mock.calls[0]!;
    expect(url).toBe(
      'https://email.eu-west-1.amazonaws.com/v2/email/outbound-emails',
    );
    if (typeof options?.body !== 'string') {
      throw new Error('Expected JSON request body');
    }
    const body = JSON.parse(options.body);
    expect(body.FromEmailAddress).toBe('accounts@example.com');
    expect(body.Destination.ToAddresses).toEqual(['user@example.com']);
    expect(
      Buffer.from(body.Content.Raw.Data, 'base64')
        .toString()
        .includes('Reset your password'),
    ).toBe(true);
    expect(new Headers(options?.headers).has('authorization')).toBe(true);
  } finally {
    await module.close();
  }
});

it('writes local messages as MIME files without network delivery', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nestjs-mail-test-'));
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal('fetch', fetch);
  const module = await configuredModule({
    transport: 'local',
    from: 'accounts@example.com',
    directory,
  });
  try {
    await module.get(AuthMailService).sendVerificationEmail(message);
    const files = await readdir(directory);
    expect(files.length).toBe(1);
    expect(files[0]?.endsWith('.eml')).toBe(true);
    const content = await readFile(join(directory, files[0]!), 'utf8');
    expect(content.includes('Verify your email address')).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    await module.close();
    for (const file of await readdir(directory)) {
      await unlink(join(directory, file));
    }
    await rmdir(directory);
  }
});

it('does not expose provider error details through the auth callback', async () => {
  const mailbox = new InMemoryMailTransport();
  const module = await Test.createTestingModule({
    imports: [MailInfrastructureModule],
  })
    .overrideProvider(MailTransport)
    .useValue(mailbox)
    .compile();
  mailbox.failNext(
    new MailProviderError({
      provider: 'resend',
      status: 400,
      detail: 'PRIVATE_PROVIDER_MARKER',
    }),
  );
  try {
    await expect(
      module.get(AuthMailService).sendVerificationEmail(message),
    ).rejects.toThrow('Authentication email delivery failed');
  } finally {
    await module.close();
  }
});

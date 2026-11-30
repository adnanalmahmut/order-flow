import { Inject, Injectable } from '@nestjs/common';
import { html, Mailer, type MailSendOptions } from '@nestjs/mail';

export interface AuthEmail {
  user: { email: string; name: string };
  url: string;
}

@Injectable()
export class AuthMailService {
  constructor(@Inject(Mailer) private readonly mailer: Mailer) {}

  sendVerificationEmail({ user, url }: AuthEmail): Promise<void> {
    return this.send({
      to: { address: user.email, name: user.name },
      subject: 'Verify your email address',
      html: html`<p>Hello ${user.name},</p>
        <p><a href="${url}">Verify your email address</a>.</p>
        <p>If you did not create this account, ignore this email.</p>`,
      text: `Hello ${user.name},\n\nVerify your email address: ${url}\n\nIf you did not create this account, ignore this email.`,
    });
  }

  sendPasswordResetEmail({ user, url }: AuthEmail): Promise<void> {
    return this.send({
      to: { address: user.email, name: user.name },
      subject: 'Reset your password',
      html: html`<p>Hello ${user.name},</p>
        <p><a href="${url}">Reset your password</a>.</p>
        <p>If you did not request a password reset, ignore this email.</p>`,
      text: `Hello ${user.name},\n\nReset your password: ${url}\n\nIf you did not request a password reset, ignore this email.`,
    });
  }

  private async send(message: MailSendOptions): Promise<void> {
    try {
      await this.mailer.send(message);
    } catch {
      // Provider errors may echo request content, including one-time links.
      throw new Error('Authentication email delivery failed');
    }
  }
}

'use client';

import { CheckCircle2, MailCheck } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';

import { Button } from '../components/button';
import { FormAlert, useAuthSubmit } from './auth-form-kit';
import type { AuthStepProps } from './auth-types';

/** Confirmation notice panel: an icon, a short status and a supporting line. */
export function InboxNotice({
  title,
  detail,
  done = false,
  children,
}: {
  title: string;
  detail: string;
  done?: boolean;
  children?: ReactNode;
}) {
  const Icon = done ? CheckCircle2 : MailCheck;
  return (
    <div className="flex flex-col gap-3 rounded-md border bg-muted p-4">
      <div className="flex items-center gap-2.5">
        <span className="grid size-9 flex-none place-items-center rounded-full bg-secondary text-secondary-foreground">
          <Icon aria-hidden="true" className="size-4" />
        </span>
        <div className="flex flex-col">
          <b className="text-sm text-foreground">{title}</b>
          <small className="text-xs text-muted-foreground">{detail}</small>
        </div>
      </div>
      {children}
    </div>
  );
}

const RESEND_COOLDOWN_SECONDS = 30;

export function ResendVerification(step: AuthStepProps) {
  const [cooldown, setCooldown] = useState(0);
  const [sent, setSent] = useState(false);
  const { error, submit } = useAuthSubmit(step, async () => {
    await step.onResendVerification(step.email);
    setSent(true);
    setCooldown(RESEND_COOLDOWN_SECONDS);
  });
  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setTimeout(() => setCooldown((seconds) => seconds - 1), 1000);
    return () => clearTimeout(timer);
  }, [cooldown]);
  return (
    <div className="flex flex-col gap-4">
      <FormAlert message={step.notice} tone="info" />
      <FormAlert message={error} />
      {sent ? (
        <FormAlert message="We sent another verification email." tone="info" />
      ) : null}
      <InboxNotice
        title="Verification link sent"
        detail="Open the link in the email to activate your account."
      >
        <Button
          variant="secondary"
          size="sm"
          className="w-fit"
          pending={step.pending}
          disabled={cooldown > 0}
          onClick={() => void submit(undefined)}
        >
          {cooldown > 0
            ? `Resend email in ${cooldown}s`
            : 'Resend verification email'}
        </Button>
      </InboxNotice>
    </div>
  );
}

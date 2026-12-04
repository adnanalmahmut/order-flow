'use client';

import { Button } from '../components/button';
import { InboxNotice, ResendVerification } from './inbox-notice';
import { ForgotPasswordForm, ResetPasswordForm } from './password-forms';
import { SignInForm } from './sign-in-form';
import { SignUpForm } from './sign-up-form';
import type { AuthStep, AuthStepProps, AuthView } from './auth-types';

function Submit({ step, label }: { step: AuthStepProps; label: string }) {
  return (
    <Button type="submit" form={step.formId} pending={step.pending}>
      {label}
    </Button>
  );
}

function BackToSignIn({ step }: { step: AuthStepProps }) {
  return (
    <Button
      variant="outline"
      disabled={step.pending}
      onClick={() => step.onViewChange('sign-in')}
    >
      Back to sign in
    </Button>
  );
}

function signIn(step: AuthStepProps, description: string): AuthStep {
  return {
    title: 'Sign in',
    description,
    body: <SignInForm {...step} />,
    footer: <Submit step={step} label="Sign in" />,
  };
}

/** Each view's heading, body and footer actions (KAF AuthModalBlock AUTH_STEPS). */
export const AUTH_STEPS: Record<AuthView, (step: AuthStepProps) => AuthStep> = {
  'sign-in': (step) =>
    signIn(step, step.reason ?? 'Enter your email and password to continue.'),
  'session-expired': (step) =>
    signIn(step, 'Your session ended. Sign in again to continue.'),
  'sign-up': (step) => ({
    title: 'Create your account',
    description:
      step.signUpDescription ??
      'Use your email address to create an OrderFlow account.',
    back: 'sign-in',
    body: <SignUpForm {...step} />,
    footer: <Submit step={step} label="Create account" />,
    footerBack: true,
  }),
  'verify-email': (step) => ({
    title: 'Check your inbox',
    description: (
      <>
        We sent a verification link to{' '}
        <strong className="text-foreground">{step.email}</strong>. Open it to
        activate your account, then sign in.
      </>
    ),
    back: 'sign-up',
    body: <ResendVerification {...step} />,
    footer: <BackToSignIn step={step} />,
  }),
  'forgot-password': (step) => ({
    title: 'Reset your password',
    description: "Enter your account email and we'll send you a reset link.",
    back: 'sign-in',
    body: <ForgotPasswordForm {...step} />,
    footer: <Submit step={step} label="Send reset link" />,
    footerBack: true,
  }),
  'reset-sent': (step) => ({
    title: 'Check your inbox',
    description: (
      <>
        If an account exists for{' '}
        <strong className="text-foreground">{step.email}</strong>, a password
        reset link is on its way.
      </>
    ),
    back: 'forgot-password',
    body: (
      <InboxNotice
        title="Reset link sent"
        detail="The link expires after a short time; request a new one if it does."
      />
    ),
    footer: <BackToSignIn step={step} />,
  }),
  'reset-password': (step) => ({
    title: 'Choose a new password',
    description:
      'You will be signed out of every device and asked to sign in again.',
    body: <ResetPasswordForm {...step} />,
    footer: <Submit step={step} label="Update password" />,
  }),
  'reset-done': (step) => ({
    title: 'Password updated',
    description: 'Sign in with your new password.',
    body: (
      <InboxNotice
        done
        title="Your password was changed"
        detail="Every other session was signed out."
      />
    ),
    footer: (
      <Button onClick={() => step.onViewChange('sign-in')}>Sign in</Button>
    ),
  }),
};

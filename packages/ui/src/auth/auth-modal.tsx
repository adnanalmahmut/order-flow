'use client';

import { ChevronLeft, Eye, EyeOff, MailCheck } from 'lucide-react';
import { useEffect, useId, useState, type ReactNode } from 'react';
import {
  useForm,
  type FieldValues,
  type Path,
  type RegisterOptions,
  type UseFormReturn,
} from 'react-hook-form';

import { Button } from '../components/button';
import { Input } from '../components/input';
import { Label } from '../components/label';
import {
  ModalBlock,
  ModalBlockBody,
  ModalBlockFooter,
  ModalBlockHeader,
} from '../components/modal-block';
import { cn } from '../lib/utils';

export type AuthView =
  | 'sign-in'
  | 'session-expired'
  | 'sign-up'
  | 'verify-email'
  | 'forgot-password'
  | 'reset-sent'
  | 'reset-password'
  | 'reset-done';

export interface AuthModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  view: AuthView;
  onViewChange: (view: AuthView) => void;
  /** Why authentication was requested, for example "Sign in to add items to your cart." */
  reason?: string;
  /** A non-error message to show on the current step, for example after verification. */
  notice?: string;
  /** Email carried between steps (never the password). */
  email: string;
  onEmailChange: (email: string) => void;
  allowSignUp: boolean;
  signUpDescription?: string;
  onSignIn: (values: { email: string; password: string }) => Promise<void>;
  onSignUp?: (values: {
    name: string;
    email: string;
    password: string;
  }) => Promise<void>;
  onRequestReset: (email: string) => Promise<void>;
  onResetPassword: (password: string) => Promise<void>;
  onResendVerification: (email: string) => Promise<void>;
  /** Turns any thrown value into an English sentence (injected; the UI knows no API). */
  describeError: (error: unknown) => string;
}

const EMAIL = {
  required: 'Enter your email address.',
  pattern: {
    value: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
    message: 'Enter a valid email address.',
  },
} satisfies RegisterOptions;
// UX hints only; Better Auth enforces the password policy.
const NEW_PASSWORD = {
  required: 'Choose a password.',
  minLength: { value: 8, message: 'Use at least 8 characters.' },
  maxLength: { value: 128, message: 'Use at most 128 characters.' },
} satisfies RegisterOptions;

/**
 * Modal-based authentication on the KAF ModalBlock. Presentational: every
 * network call is a handler supplied by the application.
 */
export function AuthModal(props: AuthModalProps) {
  const { open, onOpenChange, view, onViewChange } = props;
  const [pending, setPending] = useState(false);
  const back = (to: AuthView) => (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label="Back"
      onClick={() => onViewChange(to)}
      disabled={pending}
    >
      <ChevronLeft aria-hidden="true" />
    </Button>
  );
  const content = VIEWS[view]({ ...props, pending, setPending, back });
  return (
    <ModalBlock
      open={open}
      onOpenChange={onOpenChange}
      size="sm"
      preventClose={pending}
    >
      <ModalBlockHeader
        title={content.title}
        description={content.description}
        leadingAction={content.leading}
      />
      <ModalBlockBody>{content.body}</ModalBlockBody>
      {content.footer ? (
        <ModalBlockFooter actionsLayout="full">
          {content.footer}
        </ModalBlockFooter>
      ) : null}
    </ModalBlock>
  );
}

interface ViewArgs extends AuthModalProps {
  pending: boolean;
  setPending: (pending: boolean) => void;
  back: (to: AuthView) => ReactNode;
}

interface ViewContent {
  title: string;
  description: ReactNode;
  leading?: ReactNode;
  body: ReactNode;
  footer?: ReactNode;
}

const VIEWS: Record<AuthView, (args: ViewArgs) => ViewContent> = {
  'sign-in': (args) =>
    signInView(
      args,
      args.reason ?? 'Welcome back. Use your email and password.',
    ),
  'session-expired': (args) =>
    signInView(args, 'Your session ended. Sign in again to continue.'),
  'sign-up': (args) => ({
    title: 'Create your account',
    description:
      args.signUpDescription ??
      'Use your email address to create an OrderFlow account.',
    body: <SignUpForm {...args} />,
    footer: (
      <p className="text-center text-sm text-muted-foreground">
        Already have an account?{' '}
        <Button
          variant="link"
          className="h-auto"
          onClick={() => args.onViewChange('sign-in')}
        >
          Sign in
        </Button>
      </p>
    ),
  }),
  'verify-email': (args) => ({
    title: 'Check your inbox',
    description: (
      <>
        We sent a verification link to{' '}
        <strong className="text-foreground">{args.email}</strong>. Open it to
        activate your account, then sign in.
      </>
    ),
    body: <ResendVerification {...args} />,
    footer: (
      <Button variant="outline" onClick={() => args.onViewChange('sign-in')}>
        Back to sign in
      </Button>
    ),
  }),
  'forgot-password': (args) => ({
    title: 'Reset your password',
    description: "Enter your account email and we'll send you a reset link.",
    leading: args.back('sign-in'),
    body: <ForgotPasswordForm {...args} />,
  }),
  'reset-sent': (args) => ({
    title: 'Check your inbox',
    description: (
      <>
        If an account exists for{' '}
        <strong className="text-foreground">{args.email}</strong>, a password
        reset link is on its way.
      </>
    ),
    body: <InboxIllustration />,
    footer: (
      <Button variant="outline" onClick={() => args.onViewChange('sign-in')}>
        Back to sign in
      </Button>
    ),
  }),
  'reset-password': (args) => ({
    title: 'Choose a new password',
    description:
      'You will be signed out of every device and asked to sign in again.',
    body: <ResetPasswordForm {...args} />,
  }),
  'reset-done': (args) => ({
    title: 'Password updated',
    description: 'Sign in with your new password.',
    body: <InboxIllustration done />,
    footer: (
      <Button onClick={() => args.onViewChange('sign-in')}>Sign in</Button>
    ),
  }),
};

function signInView(args: ViewArgs, description: string): ViewContent {
  return {
    title: 'Sign in',
    description,
    body: <SignInForm {...args} />,
    footer: args.allowSignUp ? (
      <p className="text-center text-sm text-muted-foreground">
        New to OrderFlow?{' '}
        <Button
          variant="link"
          className="h-auto"
          onClick={() => args.onViewChange('sign-up')}
        >
          Create an account
        </Button>
      </p>
    ) : undefined,
  };
}

/** Runs a handler, shows its error in place, and reports success. */
function useSubmit<T>(args: ViewArgs, handler: (values: T) => Promise<void>) {
  const [error, setError] = useState<string | null>(null);
  const submit = async (values: T) => {
    setError(null);
    args.setPending(true);
    try {
      await handler(values);
    } catch (caught) {
      setError(args.describeError(caught));
    } finally {
      args.setPending(false);
    }
  };
  return { error, submit };
}

function FormAlert({
  message,
  tone = 'danger',
}: {
  message: string | null | undefined;
  tone?: 'danger' | 'info';
}) {
  if (!message) return null;
  return (
    <p
      role={tone === 'danger' ? 'alert' : 'status'}
      className={cn(
        'rounded-sm px-3 py-2.5 text-sm',
        tone === 'danger'
          ? 'bg-danger-surface text-danger'
          : 'bg-info-surface text-info',
      )}
    >
      {message}
    </p>
  );
}

function Field<T extends FieldValues>({
  form,
  name,
  label,
  type = 'text',
  autoComplete,
  rules,
  hint,
}: {
  form: UseFormReturn<T>;
  name: Path<T>;
  label: string;
  type?: string;
  autoComplete: string;
  rules: NoInfer<RegisterOptions<T, Path<T>>>;
  hint?: string;
}) {
  const id = useId();
  const [visible, setVisible] = useState(false);
  const error = form.formState.errors[name]?.message;
  const password = type === 'password';
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <div className="relative">
        <Input
          id={id}
          type={password && visible ? 'text' : type}
          autoComplete={autoComplete}
          aria-invalid={error ? true : undefined}
          aria-describedby={
            [error ? `${id}-error` : '', hint ? `${id}-hint` : '']
              .filter(Boolean)
              .join(' ') || undefined
          }
          className={password ? 'pe-11' : undefined}
          {...form.register(name, rules)}
        />
        {password ? (
          <button
            type="button"
            onClick={() => setVisible((shown) => !shown)}
            aria-label={visible ? 'Hide password' : 'Show password'}
            aria-pressed={visible}
            className="absolute end-1.5 top-1/2 inline-flex size-8 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            {visible ? (
              <EyeOff aria-hidden="true" className="size-4" />
            ) : (
              <Eye aria-hidden="true" className="size-4" />
            )}
          </button>
        ) : null}
      </div>
      {hint && !error ? (
        <p id={`${id}-hint`} className="text-xs text-muted-foreground">
          {hint}
        </p>
      ) : null}
      {typeof error === 'string' ? (
        <p id={`${id}-error`} className="text-xs font-medium text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function SignInForm(args: ViewArgs) {
  const form = useForm<{ email: string; password: string }>({
    defaultValues: { email: args.email, password: '' },
  });
  const { error, submit } = useSubmit(
    args,
    async (values: { email: string; password: string }) => {
      args.onEmailChange(values.email);
      await args.onSignIn(values);
    },
  );
  return (
    <form
      noValidate
      className="grid gap-4"
      onSubmit={(event) => void form.handleSubmit(submit)(event)}
    >
      <FormAlert message={args.notice} tone="info" />
      <FormAlert message={error} />
      <Field
        form={form}
        name="email"
        label="Email"
        type="email"
        autoComplete="email"
        rules={EMAIL}
      />
      <Field
        form={form}
        name="password"
        label="Password"
        type="password"
        autoComplete="current-password"
        rules={{ required: 'Enter your password.' }}
      />
      <div className="flex justify-end">
        <Button
          variant="link"
          className="h-auto text-xs"
          onClick={() => args.onViewChange('forgot-password')}
        >
          Forgot password?
        </Button>
      </div>
      <Button type="submit" pending={args.pending}>
        Sign in
      </Button>
    </form>
  );
}

function SignUpForm(args: ViewArgs) {
  const form = useForm<{ name: string; email: string; password: string }>({
    defaultValues: { name: '', email: args.email, password: '' },
  });
  const { error, submit } = useSubmit(
    args,
    async (values: { name: string; email: string; password: string }) => {
      args.onEmailChange(values.email);
      await args.onSignUp?.(values);
      args.onViewChange('verify-email');
    },
  );
  return (
    <form
      noValidate
      className="grid gap-4"
      onSubmit={(event) => void form.handleSubmit(submit)(event)}
    >
      <FormAlert message={error} />
      <Field
        form={form}
        name="name"
        label="Full name"
        autoComplete="name"
        rules={{
          required: 'Enter your name.',
          maxLength: { value: 100, message: 'Use at most 100 characters.' },
        }}
      />
      <Field
        form={form}
        name="email"
        label="Email"
        type="email"
        autoComplete="email"
        rules={EMAIL}
      />
      <Field
        form={form}
        name="password"
        label="Password"
        type="password"
        autoComplete="new-password"
        rules={NEW_PASSWORD}
        hint="At least 8 characters."
      />
      <Button type="submit" pending={args.pending}>
        Create account
      </Button>
    </form>
  );
}

function ForgotPasswordForm(args: ViewArgs) {
  const form = useForm<{ email: string }>({
    defaultValues: { email: args.email },
  });
  const { error, submit } = useSubmit(
    args,
    async ({ email }: { email: string }) => {
      args.onEmailChange(email);
      await args.onRequestReset(email);
      args.onViewChange('reset-sent');
    },
  );
  return (
    <form
      noValidate
      className="grid gap-4 pb-3"
      onSubmit={(event) => void form.handleSubmit(submit)(event)}
    >
      <FormAlert message={args.notice} tone="info" />
      <FormAlert message={error} />
      <Field
        form={form}
        name="email"
        label="Email"
        type="email"
        autoComplete="email"
        rules={EMAIL}
      />
      <Button type="submit" pending={args.pending}>
        Send reset link
      </Button>
    </form>
  );
}

function ResetPasswordForm(args: ViewArgs) {
  const form = useForm<{ password: string; confirm: string }>({
    defaultValues: { password: '', confirm: '' },
  });
  const { error, submit } = useSubmit(
    args,
    async ({ password }: { password: string; confirm: string }) => {
      await args.onResetPassword(password);
      args.onViewChange('reset-done');
    },
  );
  return (
    <form
      noValidate
      className="grid gap-4 pb-3"
      onSubmit={(event) => void form.handleSubmit(submit)(event)}
    >
      <FormAlert message={error} />
      <Field
        form={form}
        name="password"
        label="New password"
        type="password"
        autoComplete="new-password"
        rules={NEW_PASSWORD}
        hint="At least 8 characters."
      />
      <Field
        form={form}
        name="confirm"
        label="Confirm new password"
        type="password"
        autoComplete="new-password"
        rules={{
          required: 'Repeat the new password.',
          validate: (value) =>
            value === form.getValues('password') ||
            'The passwords do not match.',
        }}
      />
      <Button type="submit" pending={args.pending}>
        Update password
      </Button>
    </form>
  );
}

const RESEND_COOLDOWN_SECONDS = 30;

function ResendVerification(args: ViewArgs) {
  const [cooldown, setCooldown] = useState(0);
  const [sent, setSent] = useState(false);
  const { error, submit } = useSubmit(args, async () => {
    await args.onResendVerification(args.email);
    setSent(true);
    setCooldown(RESEND_COOLDOWN_SECONDS);
  });
  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setTimeout(() => setCooldown((seconds) => seconds - 1), 1000);
    return () => clearTimeout(timer);
  }, [cooldown]);
  return (
    <div className="grid gap-4 pb-1">
      <InboxIllustration />
      <FormAlert message={args.notice} tone="info" />
      <FormAlert message={error} />
      {sent ? (
        <FormAlert message="We sent another verification email." tone="info" />
      ) : null}
      <Button
        variant="secondary"
        pending={args.pending}
        disabled={cooldown > 0}
        onClick={() => void submit(undefined)}
      >
        {cooldown > 0
          ? `Resend email in ${cooldown}s`
          : 'Resend verification email'}
      </Button>
    </div>
  );
}

function InboxIllustration({ done = false }: { done?: boolean }) {
  return (
    <div className="flex justify-center py-2">
      <span className="flex size-14 items-center justify-center rounded-full bg-secondary text-secondary-foreground">
        <MailCheck
          aria-hidden="true"
          className={cn('size-6', done && 'text-success')}
        />
      </span>
    </div>
  );
}

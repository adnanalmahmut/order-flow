'use client';

import { Eye, EyeOff } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import type {
  FieldValues,
  Path,
  RegisterOptions,
  UseFormReturn,
} from 'react-hook-form';

import { Input } from '../components/input';
import { Label } from '../components/label';
import { cn } from '../lib/utils';
import type { AuthStepProps } from './auth-types';

export const EMAIL_RULES = {
  required: 'Enter your email address.',
  pattern: {
    value: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
    message: 'Enter a valid email address.',
  },
} satisfies RegisterOptions;

// UX hints only; Better Auth enforces the password policy.
export const NEW_PASSWORD_RULES = {
  required: 'Choose a password.',
  minLength: { value: 8, message: 'Use at least 8 characters.' },
  maxLength: { value: 128, message: 'Use at most 128 characters.' },
} satisfies RegisterOptions;

/** Runs a step's handler, keeps its error for display and drives the shared pending state. */
export function useAuthSubmit<T>(
  step: Pick<AuthStepProps, 'setPending' | 'describeError'>,
  handler: (values: T) => Promise<void>,
) {
  const [error, setError] = useState<string | null>(null);
  const submit = async (values: T) => {
    setError(null);
    step.setPending(true);
    try {
      await handler(values);
    } catch (caught) {
      setError(step.describeError(caught));
    } finally {
      step.setPending(false);
    }
  };
  return { error, submit };
}

export function FormAlert({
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

/** Form field wrapper: label above a filled input, with inline error and hint. */
export function AuthField<T extends FieldValues>({
  form,
  name,
  label,
  type = 'text',
  autoComplete,
  rules,
  hint,
  placeholder,
}: {
  form: UseFormReturn<T>;
  name: Path<T>;
  label: string;
  type?: string;
  autoComplete: string;
  rules: NoInfer<RegisterOptions<T, Path<T>>>;
  hint?: string;
  placeholder?: string;
}) {
  const id = useId();
  const [visible, setVisible] = useState(false);
  const error = form.formState.errors[name]?.message;
  const password = type === 'password';
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id} className="text-xs font-semibold-plus">
        {label}
      </Label>
      <div className="relative">
        <Input
          id={id}
          type={password && visible ? 'text' : type}
          autoComplete={autoComplete}
          placeholder={placeholder}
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
            className="absolute end-1.5 top-1/2 inline-flex size-8 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-secondary hover:text-secondary-foreground"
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

/** A text-style action inside the form, such as "Forgot password?". */
export function AuthLink({
  children,
  onClick,
  muted = false,
}: {
  children: ReactNode;
  onClick: () => void;
  muted?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'cursor-pointer rounded-xs bg-transparent p-0 text-xs',
        muted
          ? 'text-muted-foreground hover:text-link'
          : 'font-semibold text-link hover:underline',
      )}
    >
      {children}
    </button>
  );
}

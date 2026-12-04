'use client';

import { useForm } from 'react-hook-form';

import {
  AuthField,
  EMAIL_RULES,
  FormAlert,
  NEW_PASSWORD_RULES,
  useAuthSubmit,
} from './auth-form-kit';
import type { AuthStepProps } from './auth-types';

export function ForgotPasswordForm(step: AuthStepProps) {
  const form = useForm<{ email: string }>({
    defaultValues: { email: step.email },
  });
  const { error, submit } = useAuthSubmit(
    step,
    async ({ email }: { email: string }) => {
      step.onEmailChange(email);
      await step.onRequestReset(email);
      step.onViewChange('reset-sent');
    },
  );
  return (
    <form
      id={step.formId}
      noValidate
      className="flex flex-col gap-4"
      onSubmit={(event) => void form.handleSubmit(submit)(event)}
    >
      <FormAlert message={step.notice} tone="info" />
      <FormAlert message={error} />
      <AuthField
        form={form}
        name="email"
        label="Email"
        type="email"
        autoComplete="email"
        placeholder="name@example.com"
        rules={EMAIL_RULES}
      />
    </form>
  );
}

interface ResetValues {
  password: string;
  confirm: string;
}

export function ResetPasswordForm(step: AuthStepProps) {
  const form = useForm<ResetValues>({
    defaultValues: { password: '', confirm: '' },
  });
  const { error, submit } = useAuthSubmit(
    step,
    async ({ password }: ResetValues) => {
      await step.onResetPassword(password);
      step.onViewChange('reset-done');
    },
  );
  return (
    <form
      id={step.formId}
      noValidate
      className="flex flex-col gap-4"
      onSubmit={(event) => void form.handleSubmit(submit)(event)}
    >
      <FormAlert message={error} />
      <AuthField
        form={form}
        name="password"
        label="New password"
        type="password"
        autoComplete="new-password"
        rules={NEW_PASSWORD_RULES}
        hint="At least 8 characters."
      />
      <AuthField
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
    </form>
  );
}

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

interface Values {
  name: string;
  email: string;
  password: string;
}

export function SignUpForm(step: AuthStepProps) {
  const form = useForm<Values>({
    defaultValues: { name: '', email: step.email, password: '' },
  });
  const { error, submit } = useAuthSubmit(step, async (values: Values) => {
    step.onEmailChange(values.email);
    await step.onSignUp?.(values);
    step.onViewChange('verify-email');
  });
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
        name="name"
        label="Full name"
        autoComplete="name"
        rules={{
          required: 'Enter your name.',
          maxLength: { value: 100, message: 'Use at most 100 characters.' },
        }}
      />
      <AuthField
        form={form}
        name="email"
        label="Email"
        type="email"
        autoComplete="email"
        placeholder="name@example.com"
        rules={EMAIL_RULES}
      />
      <AuthField
        form={form}
        name="password"
        label="Password"
        type="password"
        autoComplete="new-password"
        rules={NEW_PASSWORD_RULES}
        hint="At least 8 characters."
      />
    </form>
  );
}

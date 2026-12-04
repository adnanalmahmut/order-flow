'use client';

import { useForm } from 'react-hook-form';

import {
  AuthField,
  AuthLink,
  EMAIL_RULES,
  FormAlert,
  useAuthSubmit,
} from './auth-form-kit';
import type { AuthStepProps } from './auth-types';

interface Values {
  email: string;
  password: string;
}

export function SignInForm(step: AuthStepProps) {
  const form = useForm<Values>({
    defaultValues: { email: step.email, password: '' },
  });
  const { error, submit } = useAuthSubmit(step, async (values: Values) => {
    step.onEmailChange(values.email);
    await step.onSignIn(values);
  });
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
      <AuthField
        form={form}
        name="password"
        label="Password"
        type="password"
        autoComplete="current-password"
        rules={{ required: 'Enter your password.' }}
      />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <AuthLink onClick={() => step.onViewChange('forgot-password')}>
          Forgot password?
        </AuthLink>
        {step.allowSignUp ? (
          <AuthLink muted onClick={() => step.onViewChange('sign-up')}>
            New to OrderFlow?{' '}
            <span className="font-semibold">Create an account</span>
          </AuthLink>
        ) : null}
      </div>
    </form>
  );
}

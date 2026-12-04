import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';

import { AuthModal, type AuthView } from '../auth/auth-modal';

const meta: Meta = {
  title: 'Auth/Modal',
  parameters: { layout: 'fullscreen' },
};
export default meta;

const done = () => Promise.resolve();

function Modal({ initial }: { initial: AuthView }) {
  const [view, setView] = useState<AuthView>(initial);
  const [email, setEmail] = useState('ada@example.com');
  return (
    <AuthModal
      open
      onOpenChange={() => undefined}
      view={view}
      onViewChange={setView}
      email={email}
      onEmailChange={setEmail}
      allowSignUp
      onSignIn={done}
      onSignUp={done}
      onRequestReset={done}
      onResetPassword={done}
      onResendVerification={done}
      describeError={() => 'Something went wrong. Try again.'}
    />
  );
}

const story = (initial: AuthView, dark = false): StoryObj => ({
  render: () => <Modal initial={initial} />,
  ...(dark ? { globals: { theme: 'dark' } } : {}),
});

export const SignIn = story('sign-in');
export const SignInDark = story('sign-in', true);
export const SignUp = story('sign-up');
export const VerifyEmail = story('verify-email');
export const ForgotPassword = story('forgot-password');
export const ResetSent = story('reset-sent');
export const ResetPassword = story('reset-password');
export const ResetDone = story('reset-done');

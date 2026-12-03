'use client';

import { useAuth } from '@repo/api-client/auth-controller';
import { describeError } from '@repo/api-client/messages';
import { AuthModal } from '@repo/ui/auth/auth-modal';

/** Connects the shared, presentational auth modal to this app's session controller. */
export function AuthModalHost() {
  const auth = useAuth();
  const { modal } = auth;
  return (
    <AuthModal
      open={modal.open}
      onOpenChange={modal.setOpen}
      view={modal.view}
      onViewChange={modal.setView}
      reason={modal.reason}
      notice={modal.notice}
      email={modal.email}
      onEmailChange={modal.setEmail}
      allowSignUp
      signUpDescription="Shop independent stores with one cart and one checkout."
      onSignUp={auth.signUp}
      onSignIn={auth.signIn}
      onRequestReset={auth.requestReset}
      onResetPassword={auth.resetPassword}
      onResendVerification={auth.resendVerification}
      describeError={describeError}
    />
  );
}

'use client';

import { useAuth } from '@repo/api-client/auth-controller';
import { Button } from '@repo/ui/components/button';

/** Buttons that open the authentication modal from an access screen. */
export function SignInActions({ returnTo }: { returnTo?: string }) {
  const auth = useAuth();
  return (
    <>
      <Button size="lg" onClick={() => auth.openAuth({ returnTo })}>
        Sign in
      </Button>
      <Button
        size="lg"
        variant="outline"
        onClick={() => auth.openAuth({ view: 'sign-up', returnTo })}
      >
        Create account
      </Button>
    </>
  );
}

/** Signs out from an access screen (for example a signed-in user without access). */
export function SignOutAction() {
  const auth = useAuth();
  return (
    <Button size="lg" variant="outline" onClick={() => void auth.signOut()}>
      Sign out
    </Button>
  );
}

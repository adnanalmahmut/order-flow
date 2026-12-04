'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import { authAction, authClient, fetchSession } from './auth';
import { apiFetch } from './fetcher';
import { onUnauthorized, safeReturnPath } from './auth-events';
import { isProblem } from './messages';
import { sessionQueryKey, type Session } from './session';

export type AuthStep =
  | 'sign-in'
  | 'session-expired'
  | 'sign-up'
  | 'verify-email'
  | 'forgot-password'
  | 'reset-sent'
  | 'reset-password'
  | 'reset-done';

export interface OpenAuthOptions {
  view?: 'sign-in' | 'sign-up';
  /** Shown in the modal, for example "Sign in to add items to your cart." */
  reason?: string;
  /** Same-application path to visit after signing in (never replays an action). */
  returnTo?: string;
}

interface ModalState {
  open: boolean;
  view: AuthStep;
  email: string;
  reason?: string;
  notice?: string;
  returnTo?: string;
}

export interface AuthController {
  session: Session | null;
  status: 'loading' | 'authenticated' | 'anonymous';
  modal: ModalState & {
    setOpen: (open: boolean) => void;
    setView: (view: AuthStep) => void;
    setEmail: (email: string) => void;
  };
  openAuth: (options?: OpenAuthOptions) => void;
  signIn: (values: { email: string; password: string }) => Promise<void>;
  signUp: (values: {
    name: string;
    email: string;
    password: string;
  }) => Promise<void>;
  requestReset: (email: string) => Promise<void>;
  resetPassword: (password: string) => Promise<void>;
  resendVerification: (email: string) => Promise<void>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthController | null>(null);
const CLOSED: ModalState = { open: false, view: 'sign-in', email: '' };

export interface AuthProviderProps {
  children: ReactNode;
  /** Session read during server rendering, so the first paint is correct. */
  initialSession: Session | null;
  /** Route that receives email verification and password reset links. */
  callbackPath?: string;
}

export function AuthProvider({
  children,
  initialSession,
  callbackPath = '/auth/callback',
}: AuthProviderProps) {
  const queryClient = useQueryClient();
  const router = useRouter();
  const [modal, setModal] = useState<ModalState>(CLOSED);
  // The reset token lives in memory only, for the duration of the reset step.
  const resetToken = useRef<string | null>(null);

  const sessionQuery = useQuery({
    queryKey: sessionQueryKey,
    queryFn: ({ signal }) => fetchSession(signal),
    initialData: initialSession,
    staleTime: 60_000,
  });
  const session = sessionQuery.data ?? null;

  const callbackUrl = useCallback(
    (flow: 'verified' | 'reset') =>
      `${window.location.origin}${callbackPath}?flow=${flow}`,
    [callbackPath],
  );

  // Private data never outlives the session it was fetched with.
  const resetCaches = useCallback(
    (next: Session | null) => {
      queryClient.clear();
      queryClient.setQueryData(sessionQueryKey, next);
    },
    [queryClient],
  );

  useEffect(
    () =>
      onUnauthorized(() => {
        const hadSession = queryClient.getQueryData(sessionQueryKey) != null;
        resetCaches(null);
        router.refresh();
        if (hadSession)
          setModal({ ...CLOSED, open: true, view: 'session-expired' });
      }),
    [queryClient, resetCaches, router],
  );

  // Links from verification and reset emails land on the callback route.
  // Handled exactly once: a later re-render (for example the refresh after
  // signing in) must not reopen the modal.
  const callbackHandled = useRef(false);
  useEffect(() => {
    const url = new URL(window.location.href);
    if (callbackHandled.current || url.pathname !== callbackPath) return;
    callbackHandled.current = true;
    const flow = url.searchParams.get('flow');
    const error = url.searchParams.get('error');
    const token = url.searchParams.get('token');
    // Remove the one-time token from the address bar and history at once,
    // then render the home page.
    window.history.replaceState(null, '', '/');
    router.replace('/');
    if (error) {
      setModal({
        ...CLOSED,
        open: true,
        view: flow === 'reset' ? 'forgot-password' : 'sign-in',
        notice: 'That link is invalid or has expired. Request a new one.',
      });
    } else if (flow === 'reset' && token) {
      resetToken.current = token;
      setModal({ ...CLOSED, open: true, view: 'reset-password' });
    } else if (flow === 'verified') {
      setModal({
        ...CLOSED,
        open: true,
        view: 'sign-in',
        notice: 'Your email address is verified. Sign in to continue.',
      });
    }
  }, [callbackPath, router]);

  const controller = useMemo<AuthController>(() => {
    const update = (patch: Partial<ModalState>) =>
      setModal((current) => ({ ...current, ...patch }));
    return {
      session,
      status: sessionQuery.isPending
        ? 'loading'
        : session
          ? 'authenticated'
          : 'anonymous',
      modal: {
        ...modal,
        setOpen: (open) => update(open ? { open } : { ...CLOSED }),
        setView: (view) => update({ view, notice: undefined }),
        setEmail: (email) => update({ email }),
      },
      openAuth: ({ view = 'sign-in', reason, returnTo } = {}) =>
        setModal({
          ...CLOSED,
          open: true,
          view,
          reason,
          returnTo: safeReturnPath(returnTo) ?? undefined,
        }),
      async signIn({ email, password }) {
        try {
          // Called directly: Better Auth's client follows `callbackURL` with a
          // full-page redirect after signing in. The URL is still needed for
          // the verification email that an unverified sign-in triggers.
          await apiFetch('/api/auth/sign-in/email', {
            method: 'POST',
            body: JSON.stringify({
              email,
              password,
              callbackURL: callbackUrl('verified'),
            }),
          });
        } catch (error) {
          if (isProblem(error, 'EMAIL_NOT_VERIFIED')) {
            update({
              view: 'verify-email',
              email,
              notice:
                'Verify your email address first. We sent you a new link.',
            });
            return;
          }
          throw error;
        }
        const next = await fetchSession();
        resetCaches(next);
        const returnTo = modal.returnTo;
        setModal(CLOSED);
        if (returnTo) router.push(returnTo as never);
        router.refresh();
      },
      async signUp({ name, email, password }) {
        await authAction(
          authClient.signUp.email({
            name,
            email,
            password,
            callbackURL: callbackUrl('verified'),
          }),
        );
      },
      async requestReset(email) {
        await authAction(
          authClient.requestPasswordReset({
            email,
            redirectTo: callbackUrl('reset'),
          }),
        );
      },
      async resetPassword(newPassword) {
        const token = resetToken.current;
        if (!token)
          throw Object.assign(new Error('missing token'), {
            code: 'INVALID_TOKEN',
          });
        await authAction(authClient.resetPassword({ newPassword, token }));
        resetToken.current = null;
        resetCaches(null);
      },
      async resendVerification(email) {
        await authAction(
          authClient.sendVerificationEmail({
            email,
            callbackURL: callbackUrl('verified'),
          }),
        );
      },
      async signOut() {
        await authAction(authClient.signOut());
        resetCaches(null);
        router.push('/');
        router.refresh();
      },
    };
  }, [
    session,
    sessionQuery.isPending,
    modal,
    callbackUrl,
    resetCaches,
    router,
  ]);

  return (
    <AuthContext.Provider value={controller}>{children}</AuthContext.Provider>
  );
}

export function useAuth(): AuthController {
  const controller = useContext(AuthContext);
  if (!controller)
    throw new Error('useAuth must be used inside <AuthProvider>.');
  return controller;
}

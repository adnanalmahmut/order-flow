import type { ReactNode } from 'react';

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

/** What every step receives: the modal's props plus the shared pending state. */
export interface AuthStepProps extends AuthModalProps {
  /** The id the footer's submit button targets with its `form` attribute. */
  formId: string;
  pending: boolean;
  setPending: (pending: boolean) => void;
}

/** One step of the flow: its heading, form and footer actions. */
export interface AuthStep {
  title: string;
  description: ReactNode;
  /** The step the header's Back button returns to. */
  back?: AuthView;
  body: ReactNode;
  /** Footer actions; a submit button targets the step's form by id. */
  footer: ReactNode;
  /** Form steps: render an outline Back button beside the submit action. */
  footerBack?: boolean;
}

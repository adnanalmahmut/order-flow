import type { Metadata } from 'next';

// Email links land here; the auth controller reads the result, removes any
// one-time token from the address bar and opens the matching modal step.
export const metadata: Metadata = {
  title: 'Signing in',
  referrer: 'no-referrer',
  robots: { index: false },
};

export default function AuthCallbackPage() {
  return (
    <p role="status" className="p-8 text-sm text-muted-foreground">
      Just a moment…
    </p>
  );
}

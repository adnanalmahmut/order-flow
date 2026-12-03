import { getServerSession } from '@repo/api-client/server';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import type { ReactNode } from 'react';

import { AppProviders } from '@/providers/app-providers';

import './globals.css';

export const metadata: Metadata = {
  title: { default: 'OrderFlow Merchant', template: '%s · OrderFlow Merchant' },
  description: 'Run your OrderFlow store.',
};

export default async function RootLayout({
  children,
}: {
  children: ReactNode;
}) {
  const [session, nonce] = await Promise.all([
    // An unreachable API must not take the whole shell down; pages report it.
    getServerSession().catch(() => null),
    headers().then((h) => h.get('x-nonce') ?? undefined),
  ]);
  return (
    <html lang="en" dir="ltr" suppressHydrationWarning>
      <body>
        <AppProviders initialSession={session} nonce={nonce}>
          {children}
        </AppProviders>
      </body>
    </html>
  );
}

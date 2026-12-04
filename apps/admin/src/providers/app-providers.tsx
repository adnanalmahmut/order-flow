'use client';

import { AuthProvider } from '@repo/api-client/auth-controller';
import { createQueryClient } from '@repo/api-client/query';
import type { Session } from '@repo/api-client/session';
import { Toaster } from '@repo/ui/components/toaster';
import { ThemeProvider } from '@repo/ui/theme/theme-provider';
import { QueryClientProvider } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';

import { AuthModalHost } from '@/features/auth';

export function AppProviders({
  children,
  initialSession,
  nonce,
}: {
  children: ReactNode;
  initialSession: Session | null;
  nonce?: string;
}) {
  // One client per browser tab; on the server, one per request render.
  const [queryClient] = useState(() => createQueryClient());
  return (
    <ThemeProvider nonce={nonce}>
      <QueryClientProvider client={queryClient}>
        <AuthProvider initialSession={initialSession}>
          {children}
          <AuthModalHost />
          <Toaster />
        </AuthProvider>
      </QueryClientProvider>
    </ThemeProvider>
  );
}

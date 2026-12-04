'use client';

import { authAction, authClient } from '@repo/api-client/auth';
import { sessionQueryKey } from '@repo/api-client/session';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

export interface DeviceSession {
  id: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  userAgent?: string | null;
}

const sessionsKey = ['account', 'sessions'] as const;

/** Active sessions; the proxy removes their tokens, so only ids and metadata arrive. */
export function useDeviceSessions() {
  return useQuery({
    queryKey: sessionsKey,
    queryFn: async () =>
      (await authAction(
        authClient.listSessions(),
      )) as unknown as DeviceSession[],
  });
}

export function useUpdateName() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (name: string) => authAction(authClient.updateUser({ name })),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: sessionQueryKey }),
  });
}

export function useChangePassword() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (values: { currentPassword: string; newPassword: string }) =>
      authAction(
        authClient.changePassword({ ...values, revokeOtherSessions: true }),
      ),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: sessionsKey }),
  });
}

export function useSignOutOtherDevices() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => authAction(authClient.revokeOtherSessions()),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: sessionsKey }),
  });
}

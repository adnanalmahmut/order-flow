'use client';

import { authAction, authClient } from '@repo/api-client/auth';
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';

export interface PlatformUser {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  role?: string | null;
  banned?: boolean | null;
  banReason?: string | null;
  banExpires?: string | Date | null;
  createdAt: string | Date;
}

export interface UserSession {
  id: string;
  createdAt: string | Date;
  expiresAt: string | Date;
  ipAddress?: string | null;
  userAgent?: string | null;
}

export const USERS_PAGE = 20;
const all = ['admin', 'users'] as const;

export function useUsers(search: string, page: number) {
  return useQuery({
    queryKey: [...all, 'list', search, page],
    queryFn: () =>
      authAction(
        authClient.admin.listUsers({
          query: {
            limit: USERS_PAGE,
            offset: page * USERS_PAGE,
            sortBy: 'createdAt',
            sortDirection: 'desc',
            ...(search
              ? {
                  searchField: 'email' as const,
                  searchOperator: 'contains' as const,
                  searchValue: search,
                }
              : {}),
          },
        }),
      ) as Promise<{ users: PlatformUser[]; total: number }>,
    placeholderData: keepPreviousData,
  });
}

export function useUser(id: string) {
  return useQuery({
    queryKey: [...all, 'detail', id],
    queryFn: () =>
      authAction(
        authClient.admin.getUser({ query: { id } }),
      ) as Promise<PlatformUser>,
  });
}

export function useUserSessions(userId: string, enabled: boolean) {
  return useQuery({
    queryKey: [...all, 'sessions', userId],
    queryFn: () =>
      authAction(authClient.admin.listUserSessions({ userId })).then(
        (result) => (result as { sessions: UserSession[] }).sessions,
      ),
    enabled,
  });
}

function useUserMutation<T>(
  userId: string,
  mutationFn: (variables: T) => Promise<unknown>,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: all }),
  });
}

export function useBanUser(userId: string) {
  return useUserMutation(userId, (banReason: string) =>
    authAction(
      authClient.admin.banUser({ userId, banReason: banReason || undefined }),
    ),
  );
}

export function useUnbanUser(userId: string) {
  return useUserMutation(userId, () =>
    authAction(authClient.admin.unbanUser({ userId })),
  );
}

export function useSetRole(userId: string) {
  // The client types only Better Auth's default roles; the API validates OrderFlow's.
  return useUserMutation(userId, (role: string) =>
    authAction(authClient.admin.setRole({ userId, role: role as 'admin' })),
  );
}

export function useRevokeSessions(userId: string) {
  return useUserMutation(userId, () =>
    authAction(authClient.admin.revokeUserSessions({ userId })),
  );
}

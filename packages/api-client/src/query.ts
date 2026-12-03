import { MutationCache, QueryCache, QueryClient } from '@tanstack/react-query';

import { emitUnauthorized } from './auth-events';
import { ApiProblem } from './problem';

const TRANSIENT = new Set([502, 503, 504]);

/** Queries retry at most twice, and only for transient transport failures. */
export function shouldRetryQuery(
  failureCount: number,
  error: unknown,
): boolean {
  if (failureCount >= 2 || !(error instanceof ApiProblem)) return false;
  return error.source === 'network' || TRANSIENT.has(error.status);
}

export interface QueryClientHandlers {
  /** A request was rejected because the session ended. */
  onUnauthorized?: () => void;
}

export function createQueryClient({
  onUnauthorized = emitUnauthorized,
}: QueryClientHandlers = {}): QueryClient {
  const onError = (error: unknown) => {
    if (error instanceof ApiProblem && error.status === 401) onUnauthorized?.();
  };
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        retry: shouldRetryQuery,
        refetchOnWindowFocus: false,
      },
      // Mutations change state; a retry could apply them twice.
      mutations: { retry: false },
    },
    queryCache: new QueryCache({ onError }),
    mutationCache: new MutationCache({ onError }),
  });
}

'use client';

import {
  applicantControllerHistoryV1,
  applicantControllerLatestV1,
  applicantControllerSubmitV1,
} from '@repo/api-client/endpoints/merchant-applications';
import type { MerchantApplicationRequestDto } from '@repo/api-client/model';
import { ApiProblem } from '@repo/api-client/problem';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

const latestKey = ['onboarding', 'latest'] as const;
const historyKey = ['onboarding', 'history'] as const;

/** The most recent application, or null when there is none (404). */
export function useLatestApplication() {
  return useQuery({
    queryKey: latestKey,
    queryFn: async ({ signal }) => {
      try {
        return await applicantControllerLatestV1({ signal });
      } catch (error) {
        if (error instanceof ApiProblem && error.status === 404) return null;
        throw error;
      }
    },
  });
}

export function useApplicationHistory() {
  return useQuery({
    queryKey: historyKey,
    queryFn: ({ signal }) =>
      applicantControllerHistoryV1({ limit: 20 }, { signal }),
  });
}

export function useSubmitApplication() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: MerchantApplicationRequestDto) =>
      applicantControllerSubmitV1(body),
    onSuccess: (application) => {
      queryClient.setQueryData(latestKey, application);
      void queryClient.invalidateQueries({ queryKey: historyKey });
    },
  });
}

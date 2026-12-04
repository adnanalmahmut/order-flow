'use client';

import {
  applicationAdminControllerApproveV1,
  applicationAdminControllerListV1,
  applicationAdminControllerReadV1,
  applicationAdminControllerRejectV1,
  getApplicationAdminControllerReadV1QueryKey,
} from '@repo/api-client/endpoints/merchant-application-administration';
import type { MerchantApplicationDto } from '@repo/api-client/model';
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';

export type ApplicationStatus = MerchantApplicationDto['status'];

const all = ['admin', 'applications'] as const;

export function useApplications(
  status: ApplicationStatus | undefined,
  cursor?: string,
  limit = 20,
) {
  return useQuery({
    queryKey: [...all, 'list', status ?? 'all', cursor ?? null, limit],
    queryFn: ({ signal }) =>
      applicationAdminControllerListV1({ status, cursor, limit }, { signal }),
    placeholderData: keepPreviousData,
  });
}

export function useApplication(id: string) {
  return useQuery({
    queryKey: getApplicationAdminControllerReadV1QueryKey(id),
    queryFn: ({ signal }) => applicationAdminControllerReadV1(id, { signal }),
  });
}

function useDecision<T>(
  id: string,
  decide: (variables: T) => Promise<MerchantApplicationDto>,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: decide,
    onSuccess: (application) => {
      queryClient.setQueryData(
        getApplicationAdminControllerReadV1QueryKey(id),
        application,
      );
      void queryClient.invalidateQueries({ queryKey: all });
      // An approval provisions a store.
      void queryClient.invalidateQueries({ queryKey: ['admin', 'stores'] });
    },
  });
}

export function useApproveApplication(id: string) {
  return useDecision(id, () => applicationAdminControllerApproveV1(id, {}));
}

export function useRejectApplication(id: string) {
  return useDecision(id, (rejectionReason: string) =>
    applicationAdminControllerRejectV1(id, { rejectionReason }),
  );
}

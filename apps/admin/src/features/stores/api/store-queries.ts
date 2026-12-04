'use client';

import {
  adminStoresControllerListV1,
  adminStoresControllerReactivateV1,
  adminStoresControllerReadV1,
  adminStoresControllerSuspendV1,
  getAdminStoresControllerReadV1QueryKey,
} from '@repo/api-client/endpoints/store-administration';
import type { ManagedStoreDto } from '@repo/api-client/model';
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';

const all = ['admin', 'stores'] as const;

export function useStores(cursor?: string, limit = 20) {
  return useQuery({
    queryKey: [...all, 'list', cursor ?? null, limit],
    queryFn: ({ signal }) =>
      adminStoresControllerListV1({ cursor, limit }, { signal }),
    placeholderData: keepPreviousData,
  });
}

export function useStore(id: string) {
  return useQuery({
    queryKey: getAdminStoresControllerReadV1QueryKey(id),
    queryFn: ({ signal }) => adminStoresControllerReadV1(id, { signal }),
  });
}

function useStoreTransition(
  id: string,
  transition: () => Promise<ManagedStoreDto>,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: transition,
    onSuccess: (store) => {
      queryClient.setQueryData(
        getAdminStoresControllerReadV1QueryKey(id),
        store,
      );
      void queryClient.invalidateQueries({ queryKey: all });
    },
  });
}

export function useSuspendStore(id: string) {
  return useStoreTransition(id, () => adminStoresControllerSuspendV1(id, {}));
}

export function useReactivateStore(id: string) {
  return useStoreTransition(id, () =>
    adminStoresControllerReactivateV1(id, {}),
  );
}

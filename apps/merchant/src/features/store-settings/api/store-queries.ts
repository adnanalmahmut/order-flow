'use client';

import {
  getOrganizationStoreControllerReadV1QueryKey,
  organizationStoreControllerPublishV1,
  organizationStoreControllerReadV1,
  organizationStoreControllerUpdateV1,
} from '@repo/api-client/endpoints/store-management';
import type { UpdateStoreProfileRequestDto } from '@repo/api-client/model';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

export function useStore(organizationId: string) {
  return useQuery({
    queryKey: getOrganizationStoreControllerReadV1QueryKey(organizationId),
    queryFn: ({ signal }) =>
      organizationStoreControllerReadV1(organizationId, { signal }),
  });
}

function useStoreMutation<T>(
  organizationId: string,
  mutationFn: (
    variables: T,
  ) => ReturnType<typeof organizationStoreControllerReadV1>,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: (store) =>
      queryClient.setQueryData(
        getOrganizationStoreControllerReadV1QueryKey(organizationId),
        store,
      ),
  });
}

export function useUpdateStore(organizationId: string) {
  return useStoreMutation(
    organizationId,
    (body: UpdateStoreProfileRequestDto) =>
      organizationStoreControllerUpdateV1(organizationId, body),
  );
}

export function usePublishStore(organizationId: string) {
  return useStoreMutation(organizationId, () =>
    organizationStoreControllerPublishV1(organizationId, {}),
  );
}

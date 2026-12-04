'use client';

import {
  categoryAdminControllerArchiveV1,
  categoryAdminControllerCreateV1,
  categoryAdminControllerListV1,
  categoryAdminControllerUpdateV1,
} from '@repo/api-client/endpoints/category-admin';
import type { CategoryDto } from '@repo/api-client/model';
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';

const all = ['admin', 'categories'] as const;

export function useCategories(cursor?: string, limit = 50) {
  return useQuery({
    queryKey: [...all, 'list', cursor ?? null, limit],
    queryFn: ({ signal }) =>
      categoryAdminControllerListV1({ cursor, limit }, { signal }),
    placeholderData: keepPreviousData,
  });
}

function useCategoryMutation<T>(
  mutationFn: (variables: T) => Promise<CategoryDto>,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: all });
      // Shoppers' and merchants' category pickers read the public list.
      void queryClient.invalidateQueries({
        queryKey: ['catalog', 'categories'],
      });
    },
  });
}

export function useCreateCategory() {
  return useCategoryMutation((name: string) =>
    categoryAdminControllerCreateV1({ name }),
  );
}

export function useRenameCategory(id: string) {
  return useCategoryMutation((name: string) =>
    categoryAdminControllerUpdateV1(id, { name }),
  );
}

export function useArchiveCategory(id: string) {
  return useCategoryMutation(() => categoryAdminControllerArchiveV1(id, {}));
}

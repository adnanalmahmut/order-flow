'use client';

import type {
  PublicProductPageDto,
  PublicStoreDto,
} from '@repo/api-client/model';
import { describeError } from '@repo/api-client/messages';
import { Button } from '@repo/ui/components/button';
import { EmptyState, ErrorState } from '@repo/ui/components/states';
import { useInfiniteQuery } from '@tanstack/react-query';
import { SearchX } from 'lucide-react';

import {
  productPagesOptions,
  type ProductFilters,
} from '../api/catalog-queries';
import { ProductCard } from './product-card';

export interface ProductGridProps {
  filters: ProductFilters;
  firstPage: PublicProductPageDto;
  stores: Record<string, PublicStoreDto>;
  emptyTitle?: string;
}

/** Server-rendered first page, then "Load more" over the API cursor. */
export function ProductGrid({
  filters,
  firstPage,
  stores,
  emptyTitle = 'No products found',
}: ProductGridProps) {
  const query = useInfiniteQuery(productPagesOptions(filters, firstPage));
  const products = query.data?.pages.flatMap((page) => page.items) ?? [];

  if (products.length === 0) {
    return (
      <EmptyState
        icon={SearchX}
        title={emptyTitle}
        description="Try another search or category."
      />
    );
  }
  return (
    <div className="flex flex-col gap-8">
      <ul className="grid grid-cols-2 gap-x-4 gap-y-8 sm:grid-cols-3 lg:grid-cols-4">
        {products.map((product) => (
          <li key={product.id}>
            <ProductCard
              product={product}
              storeName={stores[product.storeId]?.name}
            />
          </li>
        ))}
      </ul>
      {query.isFetchNextPageError ? (
        <ErrorState
          description={describeError(query.error)}
          onRetry={() => void query.fetchNextPage()}
        />
      ) : null}
      {query.hasNextPage ? (
        <div className="flex justify-center">
          <Button
            variant="outline"
            pending={query.isFetchingNextPage}
            onClick={() => void query.fetchNextPage()}
          >
            Load more products
          </Button>
        </div>
      ) : null}
    </div>
  );
}

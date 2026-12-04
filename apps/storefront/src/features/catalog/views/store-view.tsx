import { Avatar } from '@repo/ui/components/avatar';
import { Container, Section } from '@repo/ui/layout/container';
import { notFound } from 'next/navigation';

import {
  getCategories,
  getProductPage,
  getStore,
  getStoreDirectory,
} from '../api/catalog-server';
import { CatalogFilters } from '../components/catalog-filters';
import { ProductGrid } from '../components/product-grid';
import { isUuid, normalizeSearch } from '../utils/paths';

export async function StoreView({
  slug,
  q,
  category,
}: {
  slug: string;
  q?: string;
  category?: string;
}) {
  const store = await getStore(slug);
  if (!store) notFound();
  const filters = {
    store: slug,
    search: normalizeSearch(q),
    categoryId: isUuid(category) ? category : undefined,
  };
  const [firstPage, categories, directory] = await Promise.all([
    getProductPage(filters),
    getCategories(),
    getStoreDirectory(),
  ]);
  return (
    <>
      <Section surface="tinted" spacing="compact">
        <Container className="flex flex-col gap-4 sm:flex-row sm:items-center">
          <Avatar name={store.name} className="size-16 text-lg" />
          <div className="flex flex-col gap-1.5">
            <h1 className="text-h2 font-semibold tracking-tight">
              {store.name}
            </h1>
            <p className="max-w-reading text-sm text-muted-foreground">
              {store.description}
            </p>
          </div>
        </Container>
      </Section>
      <Section spacing="compact">
        <Container className="flex flex-col gap-8">
          <h2 className="sr-only">Products from {store.name}</h2>
          <CatalogFilters
            categories={categories}
            search={filters.search}
            categoryId={filters.categoryId}
          />
          <ProductGrid
            key={JSON.stringify(filters)}
            filters={filters}
            firstPage={firstPage}
            stores={directory}
            emptyTitle="This store has no matching products"
          />
        </Container>
      </Section>
    </>
  );
}

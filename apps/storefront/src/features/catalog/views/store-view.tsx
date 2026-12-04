import { Avatar } from '@repo/ui/components/avatar';
import { Eyebrow } from '@repo/ui/components/eyebrow';
import { Container, Section } from '@repo/ui/layout/container';
import { PageBand } from '@repo/ui/layout/page-band';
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
      <PageBand
        eyebrow={
          <span className="flex items-center gap-3">
            <Avatar name={store.name} className="size-12 text-base" />
            <Eyebrow>Independent store</Eyebrow>
          </span>
        }
        title={store.name}
        description={store.description}
      >
        <CatalogFilters
          categories={categories}
          search={filters.search}
          categoryId={filters.categoryId}
        />
      </PageBand>
      <Section spacing="compact">
        <Container className="flex flex-col gap-8">
          <h2 className="sr-only">Products from {store.name}</h2>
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

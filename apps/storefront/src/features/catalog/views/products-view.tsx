import { Eyebrow } from '@repo/ui/components/eyebrow';
import { Container, Section } from '@repo/ui/layout/container';
import { PageBand } from '@repo/ui/layout/page-band';

import {
  getCategories,
  getProductPage,
  getStoreDirectory,
} from '../api/catalog-server';
import { CatalogFilters } from '../components/catalog-filters';
import { ProductGrid } from '../components/product-grid';
import { isUuid, normalizeSearch } from '../utils/paths';

export async function ProductsView({
  q,
  category,
}: {
  q?: string;
  category?: string;
}) {
  const filters = {
    search: normalizeSearch(q),
    categoryId: isUuid(category) ? category : undefined,
  };
  const [firstPage, categories, directory] = await Promise.all([
    getProductPage(filters),
    getCategories(),
    getStoreDirectory(),
  ]);
  const active = categories.find((c) => c.id === filters.categoryId);
  return (
    <>
      <PageBand
        eyebrow={<Eyebrow>Catalog</Eyebrow>}
        title={active ? active.name : 'All products'}
        description={
          filters.search
            ? `Results for "${filters.search}"`
            : 'Products from every store on OrderFlow.'
        }
      >
        <CatalogFilters
          categories={categories}
          search={filters.search}
          categoryId={filters.categoryId}
        />
      </PageBand>
      <Section spacing="compact">
        <Container className="flex flex-col gap-8">
          {/* Keyed by filters: a new search starts a new result list. */}
          <ProductGrid
            key={JSON.stringify(filters)}
            filters={filters}
            firstPage={firstPage}
            stores={directory}
          />
        </Container>
      </Section>
    </>
  );
}

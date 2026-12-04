import { Container, Section } from '@repo/ui/layout/container';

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
    <Section spacing="compact">
      <Container className="flex flex-col gap-8">
        <header className="flex flex-col gap-2">
          <h1 className="text-h2 font-semibold tracking-tight">
            {active ? active.name : 'All products'}
          </h1>
          <p className="text-sm text-muted-foreground">
            {filters.search
              ? `Results for "${filters.search}"`
              : 'Products from every store on OrderFlow.'}
          </p>
        </header>
        <CatalogFilters
          categories={categories}
          search={filters.search}
          categoryId={filters.categoryId}
        />
        {/* Keyed by filters: a new search starts a new result list. */}
        <ProductGrid
          key={JSON.stringify(filters)}
          filters={filters}
          firstPage={firstPage}
          stores={directory}
        />
      </Container>
    </Section>
  );
}

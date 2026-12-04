import { Eyebrow } from '@repo/ui/components/eyebrow';
import { EmptyState } from '@repo/ui/components/states';
import { Container, ResponsiveGrid, Section } from '@repo/ui/layout/container';
import { PageBand } from '@repo/ui/layout/page-band';
import { Store } from 'lucide-react';

import { getStores } from '../api/catalog-server';
import { StoreCard } from '../components/store-card';

export async function StoresView() {
  // Active stores; the first 100 cover the catalog this release supports.
  const stores = await getStores(100);
  return (
    <>
      <PageBand
        eyebrow={<Eyebrow>Stores</Eyebrow>}
        title="Independent stores"
        description="Shops selling on OrderFlow. Each sets its own products and prices."
      />
      <Section spacing="compact">
        <Container className="flex flex-col gap-8">
          {stores.items.length > 0 ? (
            <ResponsiveGrid columns={3}>
              {stores.items.map((store) => (
                <StoreCard key={store.id} store={store} />
              ))}
            </ResponsiveGrid>
          ) : (
            <EmptyState
              icon={Store}
              title="No stores yet"
              description="Stores appear here once they open."
            />
          )}
        </Container>
      </Section>
    </>
  );
}

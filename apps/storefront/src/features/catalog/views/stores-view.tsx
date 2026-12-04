import { EmptyState } from '@repo/ui/components/states';
import { Container, ResponsiveGrid, Section } from '@repo/ui/layout/container';
import { Store } from 'lucide-react';

import { getStores } from '../api/catalog-server';
import { StoreCard } from '../components/store-card';

export async function StoresView() {
  // Active stores; the first 100 cover the catalog this release supports.
  const stores = await getStores(100);
  return (
    <Section spacing="compact">
      <Container className="flex flex-col gap-8">
        <header className="flex flex-col gap-2">
          <h1 className="text-h2 font-semibold tracking-tight">Stores</h1>
          <p className="text-sm text-muted-foreground">
            Independent shops selling on OrderFlow.
          </p>
        </header>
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
  );
}

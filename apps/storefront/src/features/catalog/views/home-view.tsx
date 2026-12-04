import { Button } from '@repo/ui/components/button';
import { Container, ResponsiveGrid, Section } from '@repo/ui/layout/container';
import { ArrowRight } from 'lucide-react';
import Link from 'next/link';

import {
  getProductPage,
  getStoreDirectory,
  getStores,
} from '../api/catalog-server';
import { ProductCard } from '../components/product-card';
import { StoreCard } from '../components/store-card';

export async function HomeView() {
  const [products, stores, directory] = await Promise.all([
    getProductPage({}, 8),
    getStores(6),
    getStoreDirectory(),
  ]);
  return (
    <>
      <Section surface="tinted" spacing="compact">
        <Container className="flex flex-col items-start gap-5 py-6 md:py-10">
          <h1 className="max-w-3xl text-h1 font-semibold tracking-tight text-balance">
            Independent stores, one checkout.
          </h1>
          <p className="max-w-reading text-body text-muted-foreground">
            Discover products from independent shops, keep them in one cart and
            pay once. Each store ships its own part of your order.
          </p>
          <div className="flex flex-wrap gap-3">
            <Button asChild variant="brand" size="lg">
              <Link href="/products">
                Browse products <ArrowRight aria-hidden="true" />
              </Link>
            </Button>
            <Button asChild variant="outline" size="lg">
              <Link href="/stores">Explore stores</Link>
            </Button>
          </div>
        </Container>
      </Section>

      <Section spacing="compact">
        <Container className="flex flex-col gap-6">
          <div className="flex items-end justify-between gap-4">
            <h2 className="text-h3 font-semibold">Products</h2>
            <Link
              href="/products"
              className="text-sm font-semibold text-link hover:underline"
            >
              See all products
            </Link>
          </div>
          {products.items.length > 0 ? (
            <ul className="grid grid-cols-2 gap-x-4 gap-y-8 sm:grid-cols-3 lg:grid-cols-4">
              {products.items.map((product) => (
                <li key={product.id}>
                  <ProductCard
                    product={product}
                    storeName={directory[product.storeId]?.name}
                  />
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted-foreground">
              No products are available yet.
            </p>
          )}
        </Container>
      </Section>

      {stores.items.length > 0 ? (
        <Section spacing="compact" surface="subtle">
          <Container className="flex flex-col gap-6">
            <div className="flex items-end justify-between gap-4">
              <h2 className="text-h3 font-semibold">Stores</h2>
              <Link
                href="/stores"
                className="text-sm font-semibold text-link hover:underline"
              >
                See all stores
              </Link>
            </div>
            <ResponsiveGrid columns={3}>
              {stores.items.map((store) => (
                <StoreCard key={store.id} store={store} />
              ))}
            </ResponsiveGrid>
          </Container>
        </Section>
      ) : null}
    </>
  );
}

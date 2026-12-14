import { Button } from '@repo/ui/components/button';
import { Container, ResponsiveGrid, Section } from '@repo/ui/layout/container';
import Link from 'next/link';

import { merchantOrigin } from '@/lib/merchant-origin';

import {
  getCategories,
  getProductPage,
  getStoreDirectory,
  getStores,
} from '../api/catalog-server';
import { Benefits } from '../components/home/benefits';
import { CategoryGrid } from '../components/home/category-grid';
import { HomeFaq } from '../components/home/home-faq';
import { HomeHero } from '../components/home/home-hero';
import { MerchantOffer } from '../components/home/merchant-offer';
import { SectionHeading } from '../components/home/section-heading';
import { ProductCard } from '../components/product-card';
import { StoreCard } from '../components/store-card';

/** Storefront landing composition backed by live catalog data. */
export async function HomeView() {
  const [products, stores, directory, categories] = await Promise.all([
    getProductPage({}, 8),
    getStores(6),
    getStoreDirectory(),
    getCategories(),
  ]);
  return (
    <div className="flex flex-col gap-section-gap">
      <HomeHero
        products={products.items}
        storeCount={Object.keys(directory).length}
      />

      <Section spacing="none" aria-labelledby="products-title">
        <Container>
          <SectionHeading
            id="products-title"
            eyebrow="New in the catalog"
            title="Products from independent stores"
          />
          {products.items.length > 0 ? (
            <ul className="grid grid-cols-2 gap-x-3 gap-y-8 sm:grid-cols-3 md:gap-x-5 lg:grid-cols-4">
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
            <p className="text-center text-sm text-muted-foreground">
              No products are available yet.
            </p>
          )}
          <div className="mt-8 flex justify-center">
            <Button asChild variant="outline" arrow>
              <Link href="/products">See all products</Link>
            </Button>
          </div>
        </Container>
      </Section>

      <CategoryGrid categories={categories} />
      <Benefits />

      {stores.items.length > 0 ? (
        <Section spacing="none" aria-labelledby="stores-title">
          <Container>
            <SectionHeading
              id="stores-title"
              eyebrow="Stores"
              title="Meet the shops"
              description="Each store sets its own products and prices."
            />
            <ResponsiveGrid columns={3}>
              {stores.items.map((store) => (
                <StoreCard key={store.id} store={store} />
              ))}
            </ResponsiveGrid>
            <div className="mt-8 flex justify-center">
              <Button asChild variant="outline" arrow>
                <Link href="/stores">See all stores</Link>
              </Button>
            </div>
          </Container>
        </Section>
      ) : null}

      <MerchantOffer merchantOrigin={merchantOrigin()} />
      <HomeFaq />
    </div>
  );
}

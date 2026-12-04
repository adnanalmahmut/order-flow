import { Badge } from '@repo/ui/components/badge';
import { Breadcrumb } from '@repo/ui/components/breadcrumb';
import { MoneyText } from '@repo/ui/components/money-text';
import { Container, Section } from '@repo/ui/layout/container';
import Link from 'next/link';
import { notFound } from 'next/navigation';

import { AddToCart } from '@/features/cart';

import {
  getCategories,
  getProduct,
  getStoreDirectory,
} from '../api/catalog-server';
import { ProductGallery } from '../components/product-gallery';
import { isUuid, storePath } from '../utils/paths';

export async function ProductView({ id }: { id: string }) {
  if (!isUuid(id)) notFound();
  const [product, directory, categories] = await Promise.all([
    getProduct(id),
    getStoreDirectory(),
    getCategories(),
  ]);
  if (!product) notFound();
  const store = directory[product.storeId];
  const category = categories.find((c) => c.id === product.categoryId);

  return (
    <Section spacing="compact">
      <Container className="flex flex-col gap-6">
        <Breadcrumb
          items={[
            { label: 'Products', link: <Link href="/products">Products</Link> },
            ...(category
              ? [
                  {
                    label: category.name,
                    link: (
                      <Link href={`/products?category=${category.id}`}>
                        {category.name}
                      </Link>
                    ),
                  },
                ]
              : []),
            { label: product.name },
          ]}
        />
        <div className="grid gap-8 md:grid-cols-2 lg:gap-12">
          <ProductGallery images={product.images} name={product.name} />
          <div className="flex flex-col gap-5">
            <div className="flex flex-col gap-2">
              {store ? (
                <Link
                  href={storePath(store.slug)}
                  className="w-fit text-sm font-semibold text-link hover:underline"
                >
                  {store.name}
                </Link>
              ) : null}
              <h1 className="text-h2 font-semibold tracking-tight">
                {product.name}
              </h1>
              <MoneyText
                minor={product.priceMinor}
                className="text-xl font-semibold"
              />
            </div>
            {category ? <Badge tone="primary">{category.name}</Badge> : null}
            <p className="text-body leading-relaxed whitespace-pre-line text-muted-foreground">
              {product.description}
            </p>
            <AddToCart productId={product.id} productName={product.name} />
            <p className="text-xs text-muted-foreground">
              SKU <span className="font-mono">{product.sku}</span> · Stock is
              confirmed in your cart and at checkout.
            </p>
          </div>
        </div>
      </Container>
    </Section>
  );
}

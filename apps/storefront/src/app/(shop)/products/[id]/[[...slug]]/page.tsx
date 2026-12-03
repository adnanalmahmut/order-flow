import type { Metadata } from 'next';

import { getProduct, isUuid, ProductView } from '@/features/catalog';

export async function generateMetadata({
  params,
}: PageProps<'/products/[id]/[[...slug]]'>): Promise<Metadata> {
  const { id } = await params;
  const product = isUuid(id) ? await getProduct(id) : null;
  return { title: product?.name ?? 'Product' };
}

export default async function ProductPage({
  params,
}: PageProps<'/products/[id]/[[...slug]]'>) {
  const { id } = await params;
  return <ProductView id={id} />;
}

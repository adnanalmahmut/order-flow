import type { Metadata } from 'next';

import { getStore, StoreView } from '@/features/catalog';

export async function generateMetadata({
  params,
}: PageProps<'/stores/[slug]'>): Promise<Metadata> {
  const { slug } = await params;
  return { title: (await getStore(slug))?.name ?? 'Store' };
}

export default async function StorePage({
  params,
  searchParams,
}: PageProps<'/stores/[slug]'>) {
  const [{ slug }, { q, category }] = await Promise.all([params, searchParams]);
  return (
    <StoreView
      slug={slug}
      q={typeof q === 'string' ? q : undefined}
      category={typeof category === 'string' ? category : undefined}
    />
  );
}

import type { Metadata } from 'next';

import { CheckoutDetailView } from '@/features/checkouts';

export const metadata: Metadata = { title: 'Order' };

export default async function Page({ params }: PageProps<'/checkouts/[id]'>) {
  const { id } = await params;
  return <CheckoutDetailView checkoutId={id} />;
}

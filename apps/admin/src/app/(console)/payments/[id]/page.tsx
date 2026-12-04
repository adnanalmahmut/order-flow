import type { Metadata } from 'next';

import { PaymentDetailView } from '@/features/payments';

export const metadata: Metadata = { title: 'Payment' };

export default async function Page({ params }: PageProps<'/payments/[id]'>) {
  const { id } = await params;
  return <PaymentDetailView paymentId={id} />;
}

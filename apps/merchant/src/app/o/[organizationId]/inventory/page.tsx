import type { Metadata } from 'next';

import { InventoryListView } from '@/features/inventory';

export const metadata: Metadata = { title: 'Inventory' };

export default function Page() {
  return <InventoryListView />;
}

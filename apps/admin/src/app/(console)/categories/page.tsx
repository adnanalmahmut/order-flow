import type { Metadata } from 'next';

import { CategoriesView } from '@/features/categories';

export const metadata: Metadata = { title: 'Categories' };

export default function Page() {
  return <CategoriesView />;
}

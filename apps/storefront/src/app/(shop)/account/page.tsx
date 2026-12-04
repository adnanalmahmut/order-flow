import type { Metadata } from 'next';

import { AccountView } from '@/features/account';

export const metadata: Metadata = {
  title: 'Account',
  robots: { index: false },
};

export default function Page() {
  return <AccountView />;
}

import type { Meta, StoryObj } from '@storybook/react-vite';
import { createColumnHelper } from '@tanstack/react-table';
import { useState } from 'react';

import { Badge } from '../components/badge';
import { CursorPager } from '../components/cursor-pager';
import { DataTable } from '../components/data-table';
import { DateTime } from '../components/date-time';
import { MoneyText } from '../components/money-text';
import { SearchInput } from '../components/search-input';
import { EmptyState, ErrorState } from '../components/states';

const meta: Meta = { title: 'Components/Data' };
export default meta;

interface Order {
  id: string;
  store: string;
  status: 'confirmed' | 'pending_payment' | 'cancelled';
  totalMinor: number;
  createdAt: string;
}

const rows: Order[] = [
  {
    id: 'a1c3',
    store: 'Northwind Goods',
    status: 'confirmed',
    totalMinor: 4599,
    createdAt: '2026-12-01T10:00:00Z',
  },
  {
    id: 'b7d2',
    store: 'Contoso Coffee',
    status: 'pending_payment',
    totalMinor: 1250,
    createdAt: '2026-12-02T08:30:00Z',
  },
  {
    id: 'c9e8',
    store: 'Fabrikam Tools',
    status: 'cancelled',
    totalMinor: 89900,
    createdAt: '2026-12-02T16:45:00Z',
  },
];

const tone = {
  confirmed: 'success',
  pending_payment: 'warning',
  cancelled: 'neutral',
} as const;
const label = {
  confirmed: 'Confirmed',
  pending_payment: 'Pending payment',
  cancelled: 'Cancelled',
} as const;
const column = createColumnHelper<Order>();
const columns = [
  column.accessor('id', {
    header: 'Order',
    cell: (info) => (
      <a
        className="font-mono text-link hover:underline"
        href={`#${info.getValue()}`}
      >
        {info.getValue()}
      </a>
    ),
  }),
  column.accessor('store', { header: 'Store' }),
  column.accessor('status', {
    header: 'Status',
    cell: (info) => (
      <Badge tone={tone[info.getValue()]} size="sm">
        {label[info.getValue()]}
      </Badge>
    ),
  }),
  column.accessor('totalMinor', {
    header: 'Total',
    cell: (info) => <MoneyText minor={info.getValue()} />,
  }),
  column.accessor('createdAt', {
    header: 'Placed',
    cell: (info) => <DateTime value={info.getValue()} />,
  }),
];

function Orders({
  loading = false,
  data = rows,
}: {
  loading?: boolean;
  data?: Order[];
}) {
  const [query, setQuery] = useState('');
  return (
    <div className="grid gap-4 rounded-md border bg-card p-4">
      <SearchInput
        label="Search orders"
        value={query}
        onValueChange={setQuery}
        placeholder="Search orders"
      />
      <DataTable
        columns={columns}
        data={data}
        caption="Recent orders"
        getRowId={(row) => row.id}
        loading={loading}
        empty={
          <EmptyState
            title="No orders yet"
            description="Orders appear here once customers check out."
          />
        }
      />
      <CursorPager
        hasPrevious
        hasNext
        onPrevious={() => undefined}
        onNext={() => undefined}
        status="Page 2"
      />
    </div>
  );
}

export const Table: StoryObj = { render: () => <Orders /> };
export const TableDark: StoryObj = {
  render: () => <Orders />,
  globals: { theme: 'dark' },
};
export const Loading: StoryObj = { render: () => <Orders loading /> };
export const Empty: StoryObj = { render: () => <Orders data={[]} /> };
export const Error: StoryObj = {
  render: () => (
    <ErrorState
      description="We couldn't load orders."
      requestId="req_7f3a9c"
      onRetry={() => undefined}
    />
  ),
};

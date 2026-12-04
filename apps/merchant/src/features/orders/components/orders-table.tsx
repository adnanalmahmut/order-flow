'use client';

import type { MerchantStoreOrderDto } from '@repo/api-client/model';
import { DataTable } from '@repo/ui/components/data-table';
import { DateTime } from '@repo/ui/components/date-time';
import { MoneyText } from '@repo/ui/components/money-text';
import { EmptyState } from '@repo/ui/components/states';
import { createColumnHelper } from '@tanstack/react-table';
import { Receipt } from 'lucide-react';
import type { Route } from 'next';
import Link from 'next/link';
import { useMemo } from 'react';

import { workspacePath } from '@/features/workspace';

import { OrderStatusBadge } from './order-status-badge';

const column = createColumnHelper<MerchantStoreOrderDto>();

export function OrdersTable({
  organizationId,
  orders,
  loading,
}: {
  organizationId: string;
  orders: MerchantStoreOrderDto[];
  loading: boolean;
}) {
  const columns = useMemo(
    () => [
      column.accessor('id', {
        header: 'Order',
        cell: (info) => (
          <Link
            href={
              workspacePath(
                organizationId,
                `/orders/${info.getValue()}`,
              ) as Route
            }
            className="font-mono font-semibold text-link hover:underline"
          >
            {info.getValue().slice(0, 8).toUpperCase()}
          </Link>
        ),
      }),
      column.accessor('createdAt', {
        header: 'Placed',
        cell: (info) => <DateTime value={info.getValue()} />,
      }),
      column.accessor('items', {
        header: 'Items',
        cell: (info) =>
          info.getValue().reduce((sum, item) => sum + item.quantity, 0),
      }),
      column.accessor('subtotalMinor', {
        header: 'Subtotal',
        cell: (info) => <MoneyText minor={info.getValue()} />,
      }),
      column.accessor('status', {
        header: 'Status',
        cell: (info) => <OrderStatusBadge status={info.getValue()} />,
      }),
    ],
    [organizationId],
  );
  return (
    <DataTable
      columns={columns}
      data={orders}
      caption="Orders"
      getRowId={(row) => row.id}
      loading={loading}
      empty={
        <EmptyState
          icon={Receipt}
          title="No orders here"
          description="Orders for your store appear here."
        />
      }
    />
  );
}

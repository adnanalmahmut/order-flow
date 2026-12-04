'use client';

import { Button } from '@repo/ui/components/button';
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@repo/ui/components/card';
import { PageHeader } from '@repo/ui/components/page-header';
import { Skeleton } from '@repo/ui/components/skeleton';
import { Boxes, Package, Store } from 'lucide-react';
import type { Route } from 'next';
import Link from 'next/link';

import { OrdersTable, useStoreOrders } from '@/features/orders';
import { StoreStatus, useStore } from '@/features/store-settings';
import { useWorkspace, workspacePath } from '@/features/workspace';

export function OverviewView() {
  const { organizationId } = useWorkspace();
  const store = useStore(organizationId);
  const orders = useStoreOrders(organizationId, undefined, undefined, 5);
  const link = (path: string) => workspacePath(organizationId, path) as Route;
  return (
    <>
      <PageHeader
        title={store.data?.name ?? 'Overview'}
        description="Your store at a glance."
      />
      <div className="grid gap-6 lg:grid-cols-3">
        <Card>
          <CardHeader>
            <CardTitle>Store status</CardTitle>
          </CardHeader>
          <CardContent>
            {store.data ? (
              <StoreStatus store={store.data} />
            ) : (
              <Skeleton className="h-16 w-full" />
            )}
          </CardContent>
          <CardFooter>
            <Button asChild variant="outline" size="sm">
              <Link href={link('/store')}>
                <Store aria-hidden="true" /> Store settings
              </Link>
            </Button>
          </CardFooter>
        </Card>
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle>Next steps</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-3">
            <Button asChild variant="secondary">
              <Link href={link('/products')}>
                <Package aria-hidden="true" /> Manage products
              </Link>
            </Button>
            <Button asChild variant="secondary">
              <Link href={link('/inventory')}>
                <Boxes aria-hidden="true" /> Update stock
              </Link>
            </Button>
          </CardContent>
        </Card>
      </div>
      <Card padding="none" className="mt-6 gap-0">
        <CardHeader className="p-5 pb-2">
          <CardTitle>Recent orders</CardTitle>
        </CardHeader>
        <div className="px-2">
          <OrdersTable
            organizationId={organizationId}
            orders={orders.data?.items ?? []}
            loading={orders.isPending}
          />
        </div>
        <CardFooter className="border-t p-4">
          <Button asChild variant="link">
            <Link href={link('/orders')}>All orders</Link>
          </Button>
        </CardFooter>
      </Card>
    </>
  );
}

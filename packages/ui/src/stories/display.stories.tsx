import type { Meta, StoryObj } from '@storybook/react-vite';

import { Avatar } from '../components/avatar';
import { Badge } from '../components/badge';
import { Breadcrumb } from '../components/breadcrumb';
import { Button } from '../components/button';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '../components/card';
import { DateTime } from '../components/date-time';
import { MoneyText } from '../components/money-text';
import { PageHeader } from '../components/page-header';
import { Skeleton } from '../components/skeleton';

const meta: Meta = { title: 'Components/Display' };
export default meta;

function Display() {
  return (
    <div className="grid gap-8">
      <PageHeader
        breadcrumb={
          <Breadcrumb
            items={[
              { label: 'Catalog', link: <a href="#catalog">Catalog</a> },
              { label: 'Products' },
            ]}
          />
        }
        title="Products"
        description="Draft, active and archived products in your store."
        actions={<Button>New product</Button>}
      />
      <div className="flex flex-wrap gap-2">
        <Badge>Draft</Badge>
        <Badge tone="primary">Category</Badge>
        <Badge tone="success">Active</Badge>
        <Badge tone="warning">Pending payment</Badge>
        <Badge tone="danger">Suspended</Badge>
        <Badge tone="info">Under review</Badge>
        <Badge tone="highlight">New</Badge>
        <Badge tone="outline">Archived</Badge>
      </div>
      <div className="grid gap-4 md:grid-cols-3">
        <Card>
          <CardHeader>
            <CardTitle>Order total</CardTitle>
            <CardDescription>
              Placed <DateTime value="2026-12-01T14:30:00Z" />
            </CardDescription>
            <CardAction>
              <Badge tone="success" size="sm">
                Confirmed
              </Badge>
            </CardAction>
          </CardHeader>
          <CardContent>
            <MoneyText minor={129999} className="text-2xl font-semibold" />
          </CardContent>
          <CardFooter>
            <Button variant="outline" size="sm">
              View order
            </Button>
          </CardFooter>
        </Card>
        <Card variant="tinted">
          <CardHeader>
            <CardTitle>Tinted card</CardTitle>
            <CardDescription>
              KAF's borderless pale card, used in the storefront.
            </CardDescription>
          </CardHeader>
        </Card>
        <Card variant="outline">
          <CardHeader>
            <CardTitle>Loading</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-2">
            <Skeleton className="h-4 w-3/4" />
            <Skeleton className="h-4 w-1/2" />
          </CardContent>
        </Card>
      </div>
      <div className="flex items-center gap-3">
        <Avatar name="Ada Lovelace" />
        <Avatar name="Northwind" className="size-12" />
      </div>
    </div>
  );
}

export const Light: StoryObj = { render: () => <Display /> };
export const Dark: StoryObj = {
  render: () => <Display />,
  globals: { theme: 'dark' },
};

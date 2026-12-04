import type { Meta, StoryObj } from '@storybook/react-vite';
import { CreditCard, ShoppingBag, Store } from 'lucide-react';

import { Button } from '../components/button';
import { Eyebrow } from '../components/eyebrow';
import { Logo } from '../components/logo';
import { Ticker } from '../components/ticker';
import { PageBand } from '../layout/page-band';

const meta: Meta = {
  title: 'Brand/KAF storefront',
  parameters: { layout: 'fullscreen' },
};
export default meta;

function Gallery() {
  return (
    <div className="flex flex-col gap-8 pb-8">
      <PageBand
        eyebrow={<Eyebrow>Catalog</Eyebrow>}
        title="All products"
        description="Products from every store on OrderFlow."
        actions={
          <Button variant="brand" arrow>
            Browse products
          </Button>
        }
      />
      <Ticker
        label="Why shop on OrderFlow"
        items={[
          { icon: <Store aria-hidden="true" />, label: 'Independent stores' },
          {
            icon: <ShoppingBag aria-hidden="true" />,
            label: 'One cart for every store',
          },
          {
            icon: <CreditCard aria-hidden="true" />,
            label: 'Pay once at checkout',
          },
        ]}
      />
      <div className="flex flex-wrap items-end gap-8 px-8">
        <Logo size="sm" />
        <Logo size="md" />
        <Logo size="lg" />
        <div className="rounded-md bg-brand p-4">
          <Logo variant="white" alt="OrderFlow on blue" />
        </div>
      </div>
    </div>
  );
}

export const Storefront: StoryObj = { render: () => <Gallery /> };
export const StorefrontDark: StoryObj = {
  render: () => <Gallery />,
  globals: { theme: 'dark' },
};

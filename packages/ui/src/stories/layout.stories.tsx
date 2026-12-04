import type { Meta, StoryObj } from '@storybook/react-vite';
import { LayoutDashboard, Package, ShoppingBag, Store } from 'lucide-react';

import { Button } from '../components/button';
import {
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
} from '../components/card';
import { Logo } from '../components/logo';
import { PageHeader } from '../components/page-header';
import { AppShell, SidebarLink, SidebarSection } from '../layout/app-shell';
import { Container, ResponsiveGrid, Section } from '../layout/container';
import { SiteFooter, SiteHeader } from '../layout/site-header';
import { ThemeToggle } from '../theme/theme-toggle';

const meta: Meta = {
  title: 'Layout/Shells',
  parameters: { layout: 'fullscreen' },
};
export default meta;

const brand = (
  <a href="#home" className="inline-block rounded-xs">
    <Logo alt="OrderFlow home" />
  </a>
);

function Dashboard() {
  return (
    <AppShell
      brand={brand}
      appName="Merchant"
      actions={<ThemeToggle />}
      navigation={
        <>
          <SidebarSection>
            <SidebarLink active>
              <a href="#overview">
                <LayoutDashboard aria-hidden="true" /> Overview
              </a>
            </SidebarLink>
            <SidebarLink>
              <a href="#products">
                <Package aria-hidden="true" /> Products
              </a>
            </SidebarLink>
          </SidebarSection>
          <SidebarSection title="Sales">
            <SidebarLink>
              <a href="#orders">
                <ShoppingBag aria-hidden="true" /> Orders
              </a>
            </SidebarLink>
            <SidebarLink>
              <a href="#store">
                <Store aria-hidden="true" /> Store
              </a>
            </SidebarLink>
          </SidebarSection>
        </>
      }
    >
      <PageHeader
        title="Overview"
        description="Your store at a glance."
        actions={<Button>New product</Button>}
      />
      <ResponsiveGrid columns={3}>
        {['Store status', 'Products', 'Orders'].map((title) => (
          <Card key={title}>
            <CardHeader>
              <CardTitle>{title}</CardTitle>
              <CardDescription>
                Details for {title.toLowerCase()}.
              </CardDescription>
            </CardHeader>
          </Card>
        ))}
      </ResponsiveGrid>
    </AppShell>
  );
}

export const DashboardShell: StoryObj = { render: () => <Dashboard /> };
export const DashboardShellDark: StoryObj = {
  render: () => <Dashboard />,
  globals: { theme: 'dark' },
};

function Storefront() {
  return (
    <div className="min-h-dvh bg-background">
      <SiteHeader
        brand={brand}
        navigation={
          <ul className="flex items-center gap-1 text-sm font-medium">
            <li>
              <a
                className="rounded-full px-3 py-2 hover:bg-accent"
                href="#stores"
              >
                Stores
              </a>
            </li>
            <li>
              <a
                className="rounded-full px-3 py-2 hover:bg-accent"
                href="#products"
              >
                Products
              </a>
            </li>
          </ul>
        }
        actions={<Button size="sm">Sign in</Button>}
      />
      <main id="main">
        <Section surface="tinted">
          <Container className="flex flex-col items-start gap-4">
            <h1 className="text-h1 font-semibold tracking-tight">
              Independent stores, one checkout.
            </h1>
            <p className="max-w-reading text-body text-muted-foreground">
              Browse products from many stores and pay once.
            </p>
            <Button variant="brand" arrow>
              Browse products
            </Button>
          </Container>
        </Section>
      </main>
      <SiteFooter
        brand={brand}
        description="Independent stores, one cart and one checkout."
        columns={[
          { title: 'Shop', links: <a href="#products">Products</a> },
          { title: 'Your account', links: <a href="#orders">Orders</a> },
        ]}
        bottom={<small>© OrderFlow</small>}
      />
    </div>
  );
}

export const StorefrontShell: StoryObj = { render: () => <Storefront /> };
export const StorefrontShellDark: StoryObj = {
  render: () => <Storefront />,
  globals: { theme: 'dark' },
};

'use client';

import { cva, type VariantProps } from 'class-variance-authority';
import { Tabs as TabsPrimitive } from 'radix-ui';
import { createContext, useContext, type ComponentProps } from 'react';

import { cn } from '../lib/utils';

// KAF ui/Tabs.tsx variants (pill and line) on Radix instead of Base UI, so the
// system uses a single headless library.
export const Tabs = TabsPrimitive.Root;

type Variant = 'pill' | 'line';
const VariantContext = createContext<Variant>('pill');

const listVariants = cva(
  'inline-flex w-fit max-w-full items-center overflow-x-auto',
  {
    variants: {
      variant: {
        pill: 'gap-1 rounded-full border bg-background p-1',
        line: 'gap-4 border-b',
      },
    },
    defaultVariants: { variant: 'pill' },
  },
);

export function TabsList({
  className,
  variant = 'pill',
  ...props
}: ComponentProps<typeof TabsPrimitive.List> &
  VariantProps<typeof listVariants>) {
  const resolved = variant ?? 'pill';
  return (
    <VariantContext.Provider value={resolved}>
      <TabsPrimitive.List
        data-slot="tabs-list"
        className={cn(listVariants({ variant: resolved }), className)}
        {...props}
      />
    </VariantContext.Provider>
  );
}

export function TabsTrigger({
  className,
  ...props
}: ComponentProps<typeof TabsPrimitive.Trigger>) {
  const variant = useContext(VariantContext);
  return (
    <TabsPrimitive.Trigger
      data-slot="tabs-trigger"
      className={cn(
        'inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 text-sm font-semibold whitespace-nowrap text-muted-foreground transition-colors disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-4',
        variant === 'pill'
          ? 'h-8 rounded-full px-3.5 hover:bg-secondary hover:text-secondary-foreground data-[state=active]:bg-primary data-[state=active]:text-primary-foreground'
          : '-mb-px h-10 border-b-2 border-transparent px-0.5 hover:text-foreground data-[state=active]:border-primary data-[state=active]:text-foreground',
        className,
      )}
      {...props}
    />
  );
}

export function TabsContent({
  className,
  ...props
}: ComponentProps<typeof TabsPrimitive.Content>) {
  return (
    <TabsPrimitive.Content
      data-slot="tabs-content"
      className={cn('pt-4', className)}
      {...props}
    />
  );
}

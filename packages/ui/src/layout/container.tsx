import { cva, type VariantProps } from 'class-variance-authority';
import type { ComponentProps, ElementType } from 'react';

import { cn } from '../lib/utils';

// KAF layout/Container.tsx: content (75rem) and reading (45rem) widths with
// fluid gutters, expressed as utilities instead of global classes.
const containerVariants = cva(
  'mx-auto w-[min(calc(100%_-_2*var(--spacing-gutter)),var(--container-content))]',
  {
    variants: {
      size: {
        content: '',
        reading:
          'w-[min(calc(100%_-_2*var(--spacing-gutter)),var(--container-reading))]',
      },
    },
    defaultVariants: { size: 'content' },
  },
);

export function Container({
  as: Tag = 'div',
  size,
  className,
  ...props
}: ComponentProps<'div'> &
  VariantProps<typeof containerVariants> & { as?: ElementType }) {
  return (
    <Tag className={cn(containerVariants({ size }), className)} {...props} />
  );
}

// KAF layout/Section.tsx: vertical rhythm and surface.
const sectionVariants = cva('relative', {
  variants: {
    spacing: {
      default: 'py-section-compact md:py-section',
      compact: 'py-section-compact',
      none: '',
    },
    surface: { default: '', subtle: 'bg-canvas', tinted: 'bg-card-tinted' },
  },
  defaultVariants: { spacing: 'default', surface: 'default' },
});

export function Section({
  spacing,
  surface,
  className,
  ...props
}: ComponentProps<'section'> & VariantProps<typeof sectionVariants>) {
  return (
    <section
      className={cn(sectionVariants({ spacing, surface }), className)}
      {...props}
    />
  );
}

// KAF layout/ResponsiveGrid.tsx presets.
const gridVariants = cva('grid grid-cols-1 gap-4 md:gap-5 lg:gap-6', {
  variants: {
    columns: {
      2: 'md:grid-cols-2',
      3: 'md:grid-cols-2 lg:grid-cols-3',
      4: 'sm:grid-cols-2 lg:grid-cols-4',
    },
  },
  defaultVariants: { columns: 3 },
});

export function ResponsiveGrid({
  columns,
  className,
  ...props
}: ComponentProps<'div'> & VariantProps<typeof gridVariants>) {
  return (
    <div className={cn(gridVariants({ columns }), className)} {...props} />
  );
}

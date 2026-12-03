'use client';

import { cva, type VariantProps } from 'class-variance-authority';
import { Dialog as SheetPrimitive } from 'radix-ui';
import type { ComponentProps } from 'react';

import { cn } from '../lib/utils';
import { DialogCloseButton } from './dialog';

// Side panel built on Dialog (focus trap, Escape, focus return).
export const Sheet = SheetPrimitive.Root;
export const SheetTrigger = SheetPrimitive.Trigger;
export const SheetClose = SheetPrimitive.Close;

const sheetVariants = cva(
  'fixed z-(--z-overlay) flex flex-col gap-4 bg-background text-foreground shadow-modal outline-none',
  {
    variants: {
      side: {
        end: 'inset-y-0 end-0 h-full w-[min(22rem,calc(100%-3rem))] border-s data-[state=closed]:animate-slide-out-end data-[state=open]:animate-slide-in-end',
        start:
          'inset-y-0 start-0 h-full w-[min(22rem,calc(100%-3rem))] border-e data-[state=closed]:animate-slide-out-start data-[state=open]:animate-slide-in-start',
        bottom:
          'inset-x-0 bottom-0 max-h-[85dvh] rounded-t-md border-t data-[state=closed]:animate-rise-out data-[state=open]:animate-rise-in',
      },
    },
    defaultVariants: { side: 'end' },
  },
);

export function SheetContent({
  className,
  children,
  side,
  ...props
}: ComponentProps<typeof SheetPrimitive.Content> &
  VariantProps<typeof sheetVariants>) {
  return (
    <SheetPrimitive.Portal>
      <SheetPrimitive.Overlay className="fixed inset-0 z-(--z-overlay) bg-overlay data-[state=closed]:animate-fade-out data-[state=open]:animate-fade-in" />
      <SheetPrimitive.Content
        data-slot="sheet-content"
        className={cn(sheetVariants({ side }), className)}
        {...props}
      >
        {children}
        <DialogCloseButton className="absolute end-3 top-3" />
      </SheetPrimitive.Content>
    </SheetPrimitive.Portal>
  );
}

export function SheetHeader({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      className={cn('flex flex-col gap-1 px-5 pt-5 pe-14', className)}
      {...props}
    />
  );
}

export function SheetTitle({
  className,
  ...props
}: ComponentProps<typeof SheetPrimitive.Title>) {
  return (
    <SheetPrimitive.Title
      className={cn('text-lg font-semibold', className)}
      {...props}
    />
  );
}

export function SheetDescription({
  className,
  ...props
}: ComponentProps<typeof SheetPrimitive.Description>) {
  return (
    <SheetPrimitive.Description
      className={cn('text-sm text-muted-foreground', className)}
      {...props}
    />
  );
}

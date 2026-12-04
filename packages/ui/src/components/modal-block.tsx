'use client';

import { cva, type VariantProps } from 'class-variance-authority';
import type { ComponentProps, ReactNode } from 'react';

import { cn } from '../lib/utils';
import {
  Dialog,
  DialogClose,
  DialogCloseButton,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from './dialog';

// Adapted from KAF blocks/ModalBlock.tsx: sized modal with header, scrollable
// body and footer layouts, bottom sheet on mobile. Changes: the visible title
// and description are the dialog's accessible name and description (KAF
// announced a hidden generic title), positioning is logical, labels English.
const modalVariants = cva('flex flex-col', {
  variants: {
    size: {
      sm: 'sm:max-w-sm',
      md: 'sm:max-w-md',
      lg: 'sm:max-w-lg',
      xl: 'sm:max-w-2xl',
      '2xl': 'sm:max-w-4xl',
    },
    // KAF heights: the sheet leaves room below the navbar on phones; the
    // centered dialog keeps 5.5rem above and below on larger screens.
    height: {
      auto: 'h-auto max-h-[calc(100dvh-5.5rem)] sm:max-h-[calc(100dvh-11rem)]',
      viewport: 'h-[calc(100dvh-5.5rem)] sm:h-[calc(100dvh-11rem)]',
    },
    behavior: {
      sheetOnMobile: 'rounded-t-md rounded-b-none sm:rounded-md',
      centered: 'rounded-md',
    },
  },
  defaultVariants: { size: 'md', height: 'auto', behavior: 'sheetOnMobile' },
});

export interface ModalBlockProps extends Omit<
  VariantProps<typeof modalVariants>,
  'behavior'
> {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
  /** Bottom-docked sheet on small screens, centered from `sm` (KAF default). */
  sheetOnMobile?: boolean;
  className?: string;
  /** Keeps focus inside while a request is pending by refusing to close. */
  preventClose?: boolean;
}

export function ModalBlock({
  open,
  onOpenChange,
  children,
  size,
  height,
  sheetOnMobile = true,
  className,
  preventClose = false,
}: ModalBlockProps) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) =>
        preventClose && !next ? undefined : onOpenChange(next)
      }
    >
      <DialogContent
        showCloseButton={false}
        overlayClassName={cn(!sheetOnMobile && 'items-center p-4')}
        className={cn(
          modalVariants({
            size,
            height,
            behavior: sheetOnMobile ? 'sheetOnMobile' : 'centered',
          }),
          className,
        )}
      >
        {children}
      </DialogContent>
    </Dialog>
  );
}

export interface ModalBlockHeaderProps {
  /**
   * The dialog's accessible name. Leave title and description out when the
   * body renders them with ModalBlockTitle and ModalBlockDescription (the
   * KAF authentication layout); the header is then an action row.
   */
  title?: ReactNode;
  description?: ReactNode;
  /** For example a Back button in a multi-step flow. */
  leadingAction?: ReactNode;
  showCloseButton?: boolean;
  align?: 'start' | 'center';
  bordered?: boolean;
  className?: string;
}

export function ModalBlockHeader({
  title,
  description,
  leadingAction,
  showCloseButton = true,
  align = 'start',
  bordered = false,
  className,
}: ModalBlockHeaderProps) {
  const centered = align === 'center';
  if (title === undefined && description === undefined) {
    // KAF ModalBlockHeader without content: back at the start, close at the end.
    return (
      <div
        data-slot="modal-header"
        className={cn(
          'flex shrink-0 items-center justify-between gap-4 px-6 py-4',
          bordered && 'border-b',
          className,
        )}
      >
        {leadingAction ?? <span aria-hidden="true" />}
        {showCloseButton ? <DialogCloseButton /> : null}
      </div>
    );
  }
  return (
    <div
      data-slot="modal-header"
      className={cn(
        'flex shrink-0 items-start gap-3 px-6 pt-5 pb-3',
        bordered && 'border-b pb-4',
        className,
      )}
    >
      {leadingAction ? (
        <div className="flex size-8 shrink-0 items-center">{leadingAction}</div>
      ) : null}
      <div
        className={cn(
          'flex min-w-0 flex-1 flex-col gap-1 pt-0.5',
          centered ? 'items-center text-center' : 'text-start',
        )}
      >
        <DialogTitle className="text-xl">{title}</DialogTitle>
        {description !== undefined ? (
          <DialogDescription>{description}</DialogDescription>
        ) : null}
      </div>
      <div className="flex size-8 shrink-0 items-center justify-end">
        {showCloseButton ? <DialogCloseButton /> : null}
      </div>
    </div>
  );
}

/** The dialog's visible, accessible title when it sits in the body (KAF auth layout). */
export function ModalBlockTitle({
  className,
  ...props
}: ComponentProps<typeof DialogTitle>) {
  return (
    <DialogTitle
      className={cn('text-2xl font-semibold tracking-tight', className)}
      {...props}
    />
  );
}

export function ModalBlockDescription(
  props: ComponentProps<typeof DialogDescription>,
) {
  return <DialogDescription {...props} />;
}

const bodyWidth = cva('mx-auto w-full', {
  variants: {
    contentMaxWidth: {
      none: '',
      sm: 'max-w-sm',
      md: 'max-w-md',
      lg: 'max-w-lg',
    },
  },
  defaultVariants: { contentMaxWidth: 'none' },
});

export function ModalBlockBody({
  children,
  scrollable = true,
  contentMaxWidth,
  className,
}: {
  children: ReactNode;
  scrollable?: boolean;
  className?: string;
} & VariantProps<typeof bodyWidth>) {
  return (
    <div
      data-slot="modal-body"
      className={cn(
        'min-h-0 flex-1 touch-pan-y px-6 py-4',
        scrollable ? 'overflow-y-auto overscroll-contain' : 'overflow-visible',
        className,
      )}
    >
      <div className={bodyWidth({ contentMaxWidth })}>{children}</div>
    </div>
  );
}

const footerLayout = cva(
  'flex w-full shrink-0 flex-wrap items-center gap-3 px-6 pt-3 pb-6',
  {
    variants: {
      actionsLayout: {
        start: 'justify-start',
        end: 'justify-end',
        center: 'justify-center',
        split: 'justify-between',
        equal: '*:flex-1',
        full: 'flex-col *:w-full',
      },
    },
    defaultVariants: { actionsLayout: 'end' },
  },
);

export function ModalBlockFooter({
  children,
  actionsLayout,
  bordered = false,
  className,
}: {
  children: ReactNode;
  bordered?: boolean;
  className?: string;
} & VariantProps<typeof footerLayout>) {
  return (
    <div
      data-slot="modal-footer"
      className={cn(
        footerLayout({ actionsLayout }),
        bordered && 'border-t pt-4',
        className,
      )}
    >
      {children}
    </div>
  );
}

export { DialogClose as ModalBlockClose };

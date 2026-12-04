import { cva, type VariantProps } from 'class-variance-authority';
import { ArrowUpRight } from 'lucide-react';
import { Slot } from 'radix-ui';
import {
  cloneElement,
  isValidElement,
  type ComponentProps,
  type ReactNode,
} from 'react';

import { cn } from '../lib/utils';
import { Spinner } from './spinner';

// KAF buttons are pills with bold labels; the brand variant keeps KAF's
// blue-and-yellow call to action for the storefront.
export const buttonVariants = cva(
  'inline-flex shrink-0 cursor-pointer items-center justify-center gap-2 rounded-full font-semibold whitespace-nowrap transition-colors duration-200 disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0',
  {
    variants: {
      variant: {
        primary:
          'bg-primary-fill text-primary-fill-foreground hover:bg-primary-fill-hover',
        secondary: 'bg-secondary text-secondary-foreground hover:bg-selected',
        outline:
          'border border-primary bg-transparent text-primary hover:bg-secondary',
        ghost: 'bg-transparent text-foreground hover:bg-accent',
        destructive:
          'bg-destructive text-destructive-foreground hover:bg-destructive-hover',
        brand: 'bg-brand text-brand-foreground hover:brightness-110',
        // KAF btn.yellow: the accent call to action on blue panels.
        yellow: 'bg-highlight text-brand hover:brightness-95',
        link: 'h-auto rounded-xs px-0 text-link underline-offset-4 hover:underline',
      },
      size: {
        sm: 'h-8 px-3.5 text-xs [&_svg:not([class*=size-])]:size-3.5',
        md: 'h-10 px-5 text-sm [&_svg:not([class*=size-])]:size-4',
        lg: 'h-12 px-6 text-base [&_svg:not([class*=size-])]:size-5',
        icon: 'size-10 [&_svg:not([class*=size-])]:size-4',
        'icon-sm': 'size-8 [&_svg:not([class*=size-])]:size-4',
      },
    },
    defaultVariants: { variant: 'primary', size: 'md' },
  },
);

export interface ButtonProps
  extends ComponentProps<'button'>, VariantProps<typeof buttonVariants> {
  /** Render the single child (for example a link) with button styling. */
  asChild?: boolean;
  /** Shows progress, announces busy state and blocks repeat activation. */
  pending?: boolean;
  /**
   * KAF call to action: the label beside a round accent capsule with an
   * arrow that widens on hover (globals.css `.btn-cta`). For the brand,
   * yellow and outline variants.
   */
  arrow?: boolean;
}

export function Button({
  className,
  variant,
  size,
  asChild = false,
  pending = false,
  arrow = false,
  disabled,
  type = 'button',
  children,
  ...props
}: ButtonProps) {
  const classes = cn(
    buttonVariants({ variant, size }),
    arrow && `btn-cta btn-cta-${size === 'sm' || size === 'lg' ? size : 'md'}`,
    className,
  );
  if (asChild) {
    // The single child (for example a link) receives the label and capsule.
    const child =
      arrow && isValidElement<{ children?: ReactNode }>(children)
        ? cloneElement(children, undefined, cta(children.props.children))
        : children;
    return (
      <Slot.Root data-slot="button" className={classes} {...props}>
        {child}
      </Slot.Root>
    );
  }
  return (
    <button
      data-slot="button"
      type={type}
      className={classes}
      disabled={disabled || pending}
      aria-busy={pending || undefined}
      {...props}
    >
      {pending ? <Spinner /> : null}
      {arrow ? cta(children) : children}
    </button>
  );
}

function cta(label: ReactNode) {
  return (
    <>
      <span data-slot="cta-label">{label}</span>
      <span data-slot="cta-arrow" className="btn-arrow" aria-hidden="true">
        <ArrowUpRight />
      </span>
    </>
  );
}

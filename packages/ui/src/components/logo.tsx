import { cva, type VariantProps } from 'class-variance-authority';

import { cn } from '../lib/utils';

/** Public path of the canonical logo (packages/ui/assets/logo.png), copied into each app by scripts/sync-brand-assets.mjs. */
export const LOGO_SRC = '/brand/logo.png';
/** Intrinsic size of the logo image; width and height keep its 631:250 ratio and avoid layout shift. */
export const LOGO_WIDTH = 631;
export const LOGO_HEIGHT = 250;

// Brand wordmark with fixed widths, natural height, and inverted white
// rendering on dark surfaces (brightness-0 invert) from a single image asset.
const logoVariants = cva('block h-auto flex-none object-contain select-none', {
  variants: {
    variant: {
      default: 'dark:brightness-0 dark:invert',
      white: 'brightness-0 invert',
    },
    size: {
      xs: 'w-14',
      sm: 'w-16',
      md: 'w-18 md:w-21',
      lg: 'w-24 md:w-28',
    },
  },
  defaultVariants: { variant: 'default', size: 'md' },
});

export interface LogoProps extends VariantProps<typeof logoVariants> {
  className?: string;
  /** Accessible name; pass an empty string where adjacent text already names the product. */
  alt?: string;
}

/**
 * The OrderFlow logo image. It renders no link: applications wrap it in their
 * router's link so the UI package stays framework-independent.
 */
export function Logo({
  variant,
  size,
  className,
  alt = 'OrderFlow',
}: LogoProps) {
  return (
    <img
      src={LOGO_SRC}
      width={LOGO_WIDTH}
      height={LOGO_HEIGHT}
      alt={alt}
      draggable={false}
      data-slot="logo"
      className={cn(logoVariants({ variant, size }), className)}
    />
  );
}

export { logoVariants };

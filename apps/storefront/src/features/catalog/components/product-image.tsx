import type { ProductImageDto } from '@repo/api-client/model';
import { cn } from '@repo/ui/lib/utils';
import { Package } from 'lucide-react';

/** Catalog images are external HTTPS URLs, so a plain lazy <img> is used. */
export function ProductImage({
  image,
  name,
  className,
  priority = false,
}: {
  image?: ProductImageDto;
  name: string;
  className?: string;
  priority?: boolean;
}) {
  if (!image) {
    return (
      <div
        className={cn(
          'flex aspect-square items-center justify-center bg-card-tinted text-muted-foreground',
          className,
        )}
      >
        <Package aria-hidden="true" className="size-10" />
      </div>
    );
  }
  return (
    // oxlint-disable-next-line nextjs/no-img-element -- catalog images are on arbitrary external hosts
    <img
      src={image.url}
      alt={image.alt ?? name}
      loading={priority ? 'eager' : 'lazy'}
      decoding="async"
      className={cn(
        'aspect-square w-full bg-card-tinted object-cover',
        className,
      )}
    />
  );
}

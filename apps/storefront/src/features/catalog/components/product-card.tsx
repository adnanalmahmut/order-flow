import type { PublicProductDto } from '@repo/api-client/model';
import { MoneyText } from '@repo/ui/components/money-text';
import Link from 'next/link';

import { productPath } from '../utils/paths';
import { ProductImage } from './product-image';

export function ProductCard({
  product,
  storeName,
}: {
  product: PublicProductDto;
  storeName?: string;
}) {
  return (
    <article className="group relative flex h-full flex-col gap-3 rounded-lg bg-card-tinted p-2.5 transition-shadow hover:shadow-floating">
      <div className="overflow-hidden rounded-md bg-background">
        <ProductImage
          image={product.images[0]}
          name={product.name}
          className="transition-transform duration-300 group-hover:scale-[1.03]"
        />
      </div>
      <div className="flex flex-1 flex-col gap-1 px-1.5 pb-1.5">
        {storeName ? (
          <p className="text-xs font-medium text-muted-foreground">
            {storeName}
          </p>
        ) : null}
        <h3 className="text-sm leading-snug font-semibold">
          {/* The whole card is the link target; the heading names it. */}
          <Link
            href={productPath(product)}
            className="after:absolute after:inset-0 after:rounded-lg"
          >
            {product.name}
          </Link>
        </h3>
        <MoneyText
          minor={product.priceMinor}
          className="mt-auto pt-1 text-base font-semibold text-primary dark:text-brand-ice"
        />
      </div>
    </article>
  );
}

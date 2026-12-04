'use client';

import type { ProductImageDto } from '@repo/api-client/model';
import { cn } from '@repo/ui/lib/utils';
import { useState } from 'react';

import { ProductImage } from './product-image';

export function ProductGallery({
  images,
  name,
}: {
  images: ProductImageDto[];
  name: string;
}) {
  const [selected, setSelected] = useState(0);
  return (
    <div className="flex flex-col gap-3">
      <div className="overflow-hidden rounded-md">
        <ProductImage image={images[selected]} name={name} priority />
      </div>
      {images.length > 1 ? (
        <ul className="flex flex-wrap gap-2" aria-label="Product images">
          {images.map((image, index) => (
            <li key={image.url}>
              <button
                type="button"
                aria-label={`Show image ${index + 1} of ${images.length}`}
                aria-pressed={index === selected}
                onClick={() => setSelected(index)}
                className={cn(
                  'block size-16 cursor-pointer overflow-hidden rounded-sm border-2',
                  index === selected ? 'border-primary' : 'border-transparent',
                )}
              >
                <ProductImage image={image} name={name} />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

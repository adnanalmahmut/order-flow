'use client';

import type { CategoryDto } from '@repo/api-client/model';
import { SearchInput } from '@repo/ui/components/search-input';
import { cn } from '@repo/ui/lib/utils';
import type { Route } from 'next';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';

/** Search and category filters live in the URL so results are shareable. */
export function CatalogFilters({
  categories,
  search,
  categoryId,
}: {
  categories: CategoryDto[];
  search?: string;
  categoryId?: string;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();

  const hrefWith = (patch: Record<string, string | undefined>) => {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(patch)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    const query = next.toString();
    return (query ? `${pathname}?${query}` : pathname) as Route;
  };

  return (
    <div className="flex flex-col gap-4">
      <SearchInput
        label="Search products"
        placeholder="Search products"
        value={search ?? ''}
        maxLength={120}
        onValueChange={(value) =>
          router.replace(hrefWith({ q: value.trim() || undefined }), {
            scroll: false,
          })
        }
      />
      <nav aria-label="Categories">
        <ul className="flex flex-wrap gap-2">
          {[{ id: undefined, name: 'All' }, ...categories].map((category) => {
            const active = category.id === categoryId;
            return (
              <li key={category.id ?? 'all'}>
                <Link
                  href={hrefWith({ category: category.id })}
                  scroll={false}
                  aria-current={active ? 'page' : undefined}
                  className={cn(
                    'inline-flex h-9 items-center rounded-full border px-4 text-sm font-medium transition-colors',
                    active
                      ? 'border-primary bg-primary text-primary-foreground'
                      : 'bg-background text-foreground hover:bg-accent',
                  )}
                >
                  {category.name}
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>
    </div>
  );
}

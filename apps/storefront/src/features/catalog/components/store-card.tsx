import type { PublicStoreDto } from '@repo/api-client/model';
import { Avatar } from '@repo/ui/components/avatar';
import Link from 'next/link';

import { storePath } from '../utils/paths';

export function StoreCard({ store }: { store: PublicStoreDto }) {
  return (
    <article className="relative flex h-full flex-col gap-4 rounded-lg bg-card-tinted p-6 transition-shadow hover:shadow-floating">
      <Avatar name={store.name} className="size-12" />
      <div className="flex flex-col gap-1.5">
        <h3 className="text-base font-semibold">
          <Link
            href={storePath(store.slug)}
            className="after:absolute after:inset-0 after:rounded-lg"
          >
            {store.name}
          </Link>
        </h3>
        <p className="line-clamp-3 text-sm text-muted-foreground">
          {store.description}
        </p>
      </div>
    </article>
  );
}

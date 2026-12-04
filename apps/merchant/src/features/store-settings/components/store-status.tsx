import type { ManagedStoreDto } from '@repo/api-client/model';
import { Badge } from '@repo/ui/components/badge';

const STATUS = {
  draft: {
    tone: 'warning',
    label: 'Draft',
    help: 'Shoppers cannot see your store yet. Publish it when your products are ready.',
  },
  active: {
    tone: 'success',
    label: 'Active',
    help: 'Your store and its active products are visible to shoppers.',
  },
  suspended: {
    tone: 'danger',
    label: 'Suspended',
    help: 'The OrderFlow team suspended this store. It is hidden from shoppers. Contact support.',
  },
} as const;

export function StoreStatus({ store }: { store: ManagedStoreDto }) {
  const status = STATUS[store.status];
  return (
    <div className="flex flex-col gap-2">
      <Badge tone={status.tone}>{status.label}</Badge>
      <p className="text-sm text-muted-foreground">{status.help}</p>
    </div>
  );
}

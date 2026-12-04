import type { ManagedStoreDto } from '@repo/api-client/model';
import { Badge } from '@repo/ui/components/badge';

const STATUS = {
  draft: { tone: 'warning', label: 'Draft' },
  active: { tone: 'success', label: 'Active' },
  suspended: { tone: 'danger', label: 'Suspended' },
} as const;

export function StoreStatusBadge({
  status,
}: {
  status: ManagedStoreDto['status'];
}) {
  return (
    <Badge tone={STATUS[status].tone} size="sm">
      {STATUS[status].label}
    </Badge>
  );
}

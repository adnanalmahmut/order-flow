import type { ManagedProductDto } from '@repo/api-client/model';
import { Badge } from '@repo/ui/components/badge';

const STATUS = {
  draft: { tone: 'warning', label: 'Draft' },
  active: { tone: 'success', label: 'Active' },
  archived: { tone: 'neutral', label: 'Archived' },
} as const;

export function ProductStatusBadge({
  status,
}: {
  status: ManagedProductDto['status'];
}) {
  const { tone, label } = STATUS[status];
  return (
    <Badge tone={tone} size="sm">
      {label}
    </Badge>
  );
}

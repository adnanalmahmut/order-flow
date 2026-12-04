import type { MerchantApplicationDto } from '@repo/api-client/model';
import { Badge } from '@repo/ui/components/badge';

const STATUS = {
  pending: { tone: 'info', label: 'Pending review' },
  approved: { tone: 'success', label: 'Approved' },
  rejected: { tone: 'danger', label: 'Rejected' },
} as const;

export function ApplicationStatusBadge({
  status,
}: {
  status: MerchantApplicationDto['status'];
}) {
  return (
    <Badge tone={STATUS[status].tone} size="sm">
      {STATUS[status].label}
    </Badge>
  );
}

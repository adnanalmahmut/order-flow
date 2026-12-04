import type { AdminPaymentDto } from '@repo/api-client/model';
import { Badge } from '@repo/ui/components/badge';

const COLLECTION = {
  provisioning: { tone: 'neutral', label: 'Provisioning' },
  awaiting_payment: { tone: 'warning', label: 'Awaiting payment' },
  requires_action: { tone: 'warning', label: 'Requires action' },
  processing: { tone: 'info', label: 'Processing' },
  captured: { tone: 'success', label: 'Captured' },
  cancelled: { tone: 'neutral', label: 'Cancelled' },
} as const;

const APPLICATION = {
  pending: { tone: 'neutral', label: 'Not applied' },
  applied: { tone: 'success', label: 'Applied to order' },
  rejected: { tone: 'danger', label: 'Rejected' },
} as const;

export function CollectionStatusBadge({
  status,
}: {
  status: AdminPaymentDto['collectionStatus'];
}) {
  return (
    <Badge tone={COLLECTION[status].tone} size="sm">
      {COLLECTION[status].label}
    </Badge>
  );
}

export function ApplicationStatusBadge({
  status,
}: {
  status: AdminPaymentDto['applicationStatus'];
}) {
  return (
    <Badge tone={APPLICATION[status].tone} size="sm">
      {APPLICATION[status].label}
    </Badge>
  );
}

export function ReviewBadge() {
  return (
    <Badge tone="danger" size="sm">
      Needs review
    </Badge>
  );
}

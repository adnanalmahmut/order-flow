import type { CheckoutStatus } from '@repo/api-client/model';
import { Badge } from '@repo/ui/components/badge';

const STATUS = {
  pending_payment: { tone: 'warning', label: 'Awaiting payment' },
  confirmed: { tone: 'success', label: 'Confirmed' },
  cancelled: { tone: 'neutral', label: 'Cancelled' },
  expired: { tone: 'neutral', label: 'Expired' },
} as const;

export function CheckoutStatusBadge({ status }: { status: CheckoutStatus }) {
  return (
    <Badge tone={STATUS[status].tone} size="sm">
      {STATUS[status].label}
    </Badge>
  );
}

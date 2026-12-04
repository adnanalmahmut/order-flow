import { Badge } from '@repo/ui/components/badge';

import type { OrderStatus } from '../api/order-queries';

const STATUS = {
  pending_payment: { tone: 'warning', label: 'Awaiting payment' },
  confirmed: { tone: 'success', label: 'Confirmed' },
  cancelled: { tone: 'neutral', label: 'Cancelled' },
  expired: { tone: 'neutral', label: 'Expired' },
} as const;

export function OrderStatusBadge({ status }: { status: OrderStatus }) {
  const { tone, label } = STATUS[status];
  return <Badge tone={tone}>{label}</Badge>;
}

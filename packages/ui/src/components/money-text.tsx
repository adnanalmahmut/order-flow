import { formatMoney } from '../lib/format';
import { cn } from '../lib/utils';

export function MoneyText({
  minor,
  className,
}: {
  minor: number;
  className?: string;
}) {
  return (
    <span className={cn('tabular-nums', className)}>{formatMoney(minor)}</span>
  );
}

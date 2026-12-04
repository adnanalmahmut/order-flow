import { formatDateTime } from '../lib/format';
import { cn } from '../lib/utils';

export function DateTime({
  value,
  style = 'datetime',
  className,
}: {
  value: string;
  style?: 'date' | 'datetime';
  className?: string;
}) {
  return (
    <time dateTime={value} className={cn('tabular-nums', className)}>
      {formatDateTime(value, style)}
    </time>
  );
}

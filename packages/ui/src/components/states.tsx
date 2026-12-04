import { CircleAlert, Inbox, type LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';

import { cn } from '../lib/utils';
import { Button } from './button';
import { CopyButton } from './copy-button';

interface StateProps {
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
}

function StateFrame({
  icon: Icon,
  tone,
  title,
  description,
  action,
  className,
  children,
}: StateProps & {
  icon: LucideIcon;
  tone: 'muted' | 'danger';
  children?: ReactNode;
}) {
  return (
    <div
      className={cn(
        'flex flex-col items-center gap-3 px-6 py-12 text-center',
        className,
      )}
    >
      <span
        className={cn(
          'flex size-11 items-center justify-center rounded-full',
          tone === 'danger'
            ? 'bg-danger-surface text-danger'
            : 'bg-secondary text-secondary-foreground',
        )}
      >
        <Icon aria-hidden="true" className="size-5" />
      </span>
      <div className="flex max-w-md flex-col gap-1">
        <p className="text-base font-semibold text-foreground">{title}</p>
        {description ? (
          <div className="text-sm text-muted-foreground">{description}</div>
        ) : null}
      </div>
      {children}
      {action}
    </div>
  );
}

export function EmptyState({
  icon = Inbox,
  ...props
}: StateProps & { icon?: LucideIcon }) {
  return <StateFrame icon={icon} tone="muted" {...props} />;
}

export interface ErrorStateProps {
  title?: string;
  description?: ReactNode;
  /** Shown so support can trace the failed request. */
  requestId?: string;
  onRetry?: () => void;
  className?: string;
}

export function ErrorState({
  title = 'Something went wrong',
  description = 'Please try again in a moment.',
  requestId,
  onRetry,
  className,
}: ErrorStateProps) {
  return (
    <div role="alert">
      <StateFrame
        icon={CircleAlert}
        tone="danger"
        title={title}
        description={description}
        className={className}
        action={
          onRetry ? (
            <Button variant="outline" size="sm" onClick={onRetry}>
              Try again
            </Button>
          ) : undefined
        }
      >
        {requestId ? (
          <p className="flex items-center gap-1 text-xs text-muted-foreground">
            Reference{' '}
            <code className="font-mono text-foreground">{requestId}</code>
            <CopyButton value={requestId} label="Copy reference" />
          </p>
        ) : null}
      </StateFrame>
    </div>
  );
}

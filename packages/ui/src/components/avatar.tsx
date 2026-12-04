'use client';

import { Avatar as AvatarPrimitive } from 'radix-ui';

import { cn } from '../lib/utils';

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return (
    (
      (parts[0]?.[0] ?? '') +
      (parts.length > 1 ? (parts.at(-1)?.[0] ?? '') : '')
    ).toUpperCase() || '?'
  );
}

/**
 * A person or store mark. The name is its accessible label, unless
 * `decorative` (inside a control that already names the person).
 */
export function Avatar({
  name,
  src,
  className,
  decorative = false,
}: {
  name: string;
  src?: string | null;
  className?: string;
  decorative?: boolean;
}) {
  return (
    <AvatarPrimitive.Root
      data-slot="avatar"
      aria-hidden={decorative || undefined}
      className={cn(
        'relative flex size-9 shrink-0 overflow-hidden rounded-full',
        className,
      )}
    >
      {src ? (
        <AvatarPrimitive.Image
          src={src}
          alt={decorative ? '' : name}
          className="aspect-square size-full object-cover"
        />
      ) : null}
      <AvatarPrimitive.Fallback
        role={decorative ? undefined : 'img'}
        aria-label={decorative ? undefined : name}
        className="flex size-full items-center justify-center bg-secondary text-xs font-semibold text-secondary-foreground"
      >
        {initials(name)}
      </AvatarPrimitive.Fallback>
    </AvatarPrimitive.Root>
  );
}

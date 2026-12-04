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

/** A person or store mark; the name is the accessible label. */
export function Avatar({
  name,
  src,
  className,
}: {
  name: string;
  src?: string | null;
  className?: string;
}) {
  return (
    <AvatarPrimitive.Root
      data-slot="avatar"
      className={cn(
        'relative flex size-9 shrink-0 overflow-hidden rounded-full',
        className,
      )}
    >
      {src ? (
        <AvatarPrimitive.Image
          src={src}
          alt={name}
          className="aspect-square size-full object-cover"
        />
      ) : null}
      <AvatarPrimitive.Fallback
        role="img"
        aria-label={name}
        className="flex size-full items-center justify-center bg-secondary text-xs font-semibold text-secondary-foreground"
      >
        {initials(name)}
      </AvatarPrimitive.Fallback>
    </AvatarPrimitive.Root>
  );
}

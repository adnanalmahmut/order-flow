'use client';

import { Search, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { cn } from '../lib/utils';
import { fieldClasses } from './input';

export interface SearchInputProps {
  /** Accessible name, for example "Search products". */
  label: string;
  value: string;
  /** Called after typing pauses, and immediately on clear. */
  onValueChange: (value: string) => void;
  placeholder?: string;
  delay?: number;
  maxLength?: number;
  className?: string;
}

export function SearchInput({
  label,
  value,
  onValueChange,
  placeholder,
  delay = 300,
  maxLength,
  className,
}: SearchInputProps) {
  const [draft, setDraft] = useState(value);
  // Follow external changes (for example navigation) without echoing them back.
  const [synced, setSynced] = useState(value);
  if (value !== synced) {
    setSynced(value);
    setDraft(value);
  }
  const callback = useRef(onValueChange);
  useEffect(() => {
    callback.current = onValueChange;
  });
  useEffect(() => {
    if (draft === value) return;
    const timer = setTimeout(() => callback.current(draft), delay);
    return () => clearTimeout(timer);
  }, [draft, value, delay]);

  return (
    <search className={cn('relative w-full max-w-sm', className)}>
      <Search
        aria-hidden="true"
        className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
      />
      <input
        type="search"
        aria-label={label}
        value={draft}
        maxLength={maxLength}
        placeholder={placeholder}
        onChange={(event) => setDraft(event.target.value)}
        className={cn(
          fieldClasses,
          'h-10 py-2 ps-9 pe-9 [&::-webkit-search-cancel-button]:hidden',
        )}
      />
      {draft ? (
        <button
          type="button"
          aria-label="Clear search"
          onClick={() => {
            setDraft('');
            callback.current('');
          }}
          className="absolute end-2 top-1/2 inline-flex size-7 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <X aria-hidden="true" className="size-3.5" />
        </button>
      ) : null}
    </search>
  );
}

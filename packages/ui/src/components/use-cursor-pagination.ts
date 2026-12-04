'use client';

import { useState } from 'react';

/**
 * Previous/next over cursor-paged results: remembers the cursors of earlier
 * pages, since the API only returns the next one. Reset it when filters change
 * (for example by keying the component on them).
 */
export function useCursorPagination<TCursor = string>() {
  const [stack, setStack] = useState<Array<TCursor | undefined>>([undefined]);
  const cursor = stack.at(-1);
  return {
    cursor,
    page: stack.length,
    hasPrevious: stack.length > 1,
    next: (nextCursor: TCursor | null | undefined) => {
      if (nextCursor !== null && nextCursor !== undefined)
        setStack((pages) => [...pages, nextCursor]);
    },
    previous: () =>
      setStack((pages) => (pages.length > 1 ? pages.slice(0, -1) : pages)),
    reset: () => setStack([undefined]),
  };
}

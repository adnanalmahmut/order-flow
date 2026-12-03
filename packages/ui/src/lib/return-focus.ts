'use client';

import { useRef } from 'react';

interface AutoFocusEvent {
  preventDefault(): void;
  readonly defaultPrevented: boolean;
}

/**
 * Radix dialogs return focus only to their own Trigger. Controlled dialogs
 * opened from any button (auth modals, confirmations) would otherwise drop
 * focus to <body> on close. Remembers the element focused at open time and
 * restores it.
 */
export function useReturnFocus<E extends AutoFocusEvent>(handlers: {
  onOpenAutoFocus?: (event: E) => void;
  onCloseAutoFocus?: (event: E) => void;
}) {
  const returnTo = useRef<HTMLElement | null>(null);
  return {
    onOpenAutoFocus(event: E) {
      // Runs before focus moves into the dialog.
      returnTo.current =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      handlers.onOpenAutoFocus?.(event);
    },
    onCloseAutoFocus(event: E) {
      handlers.onCloseAutoFocus?.(event);
      const target = returnTo.current;
      returnTo.current = null;
      if (
        event.defaultPrevented ||
        !target?.isConnected ||
        target === document.body
      )
        return;
      event.preventDefault();
      target.focus();
    },
  };
}

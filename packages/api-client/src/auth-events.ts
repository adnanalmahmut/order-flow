// Decouples the query client (which sees 401s) from the auth controller
// (which owns the session), without a circular construction order.
const target = new EventTarget();

export function emitUnauthorized(): void {
  target.dispatchEvent(new Event('unauthorized'));
}

export function onUnauthorized(listener: () => void): () => void {
  target.addEventListener('unauthorized', listener);
  return () => target.removeEventListener('unauthorized', listener);
}

/** Accepts only same-application paths ("/orders"), never "//host" or URLs. */
export function safeReturnPath(
  value: string | null | undefined,
): string | null {
  if (
    !value ||
    !value.startsWith('/') ||
    value.startsWith('//') ||
    value.includes('\\')
  )
    return null;
  try {
    const url = new URL(value, 'https://app.invalid');
    return url.origin === 'https://app.invalid'
      ? `${url.pathname}${url.search}${url.hash}`
      : null;
  } catch {
    return null;
  }
}

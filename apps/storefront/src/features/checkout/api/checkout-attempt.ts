// One Idempotency-Key per checkout attempt, tied to the quote it was created
// for. It survives a reload (sessionStorage; it is not a credential) so an
// explicit retry after a lost response cannot create a second order.
const STORAGE_KEY = 'orderflow.checkout-attempt';

interface Attempt {
  quoteToken: string;
  idempotencyKey: string;
}

function read(): Attempt | null {
  try {
    const value = JSON.parse(
      sessionStorage.getItem(STORAGE_KEY) ?? 'null',
    ) as Attempt | null;
    return value &&
      typeof value.quoteToken === 'string' &&
      typeof value.idempotencyKey === 'string'
      ? value
      : null;
  } catch {
    return null;
  }
}

/** The key for this quote: reused for retries of the same quote, new otherwise. */
export function idempotencyKeyFor(quoteToken: string): string {
  const existing = read();
  if (existing?.quoteToken === quoteToken) return existing.idempotencyKey;
  const attempt = { quoteToken, idempotencyKey: crypto.randomUUID() };
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(attempt));
  } catch {
    // Storage unavailable: the in-memory key still covers retries on this page.
  }
  return attempt.idempotencyKey;
}

/** Called once the attempt reached a terminal answer (success or a new quote). */
export function endAttempt(): void {
  try {
    sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Nothing to clear.
  }
}

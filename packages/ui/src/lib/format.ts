const money = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
});
const dateTime = new Intl.DateTimeFormat('en-US', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'UTC',
});
const date = new Intl.DateTimeFormat('en-US', {
  dateStyle: 'medium',
  timeZone: 'UTC',
});

/** Formats integer minor units (cents). The API only uses USD. */
export function formatMoney(minor: number): string {
  return money.format(minor / 100);
}

/**
 * Dates render in UTC so server and browser output are identical (no
 * hydration mismatch) and every viewer sees the same timestamp.
 */
export function formatDateTime(
  iso: string,
  style: 'date' | 'datetime' = 'datetime',
): string {
  const value = new Date(iso);
  if (Number.isNaN(value.getTime())) return '—';
  return style === 'date'
    ? date.format(value)
    : `${dateTime.format(value)} UTC`;
}

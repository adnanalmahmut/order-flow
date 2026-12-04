/**
 * Converts what a person types as a dollar amount ("12", "12.5", "1,299.99")
 * into integer cents, or null when it is not a valid positive amount with at
 * most two decimals. The API stores and validates integer minor units.
 */
export function parseDollarsToMinor(input: string): number | null {
  const value = input.trim().replace(/,/g, '').replace(/^\$/, '');
  if (!/^\d+(\.\d{1,2})?$/.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  const minor = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  return Number.isSafeInteger(minor) && minor > 0 ? minor : null;
}

/** Cents back to an editable dollar string ("1299.99"). */
export function minorToDollarsInput(minor: number): string {
  return `${Math.trunc(minor / 100)}.${String(minor % 100).padStart(2, '0')}`;
}

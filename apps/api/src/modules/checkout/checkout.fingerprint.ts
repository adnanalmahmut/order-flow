import { createHash, timingSafeEqual } from 'node:crypto';

export interface QuoteFingerprintItem {
  productId: string;
  sku: string;
  name: string;
  quantity: number;
  unitPriceMinor: number;
  lineTotalMinor: number;
}

export interface QuoteFingerprintStore {
  storeId: string;
  organizationId: string;
  storeName: string;
  storeSlug: string;
  subtotalMinor: number;
  items: readonly QuoteFingerprintItem[];
}

export interface QuoteFingerprintInput {
  customerUserId: string;
  cartId: string;
  cartRevision: number;
  currency: 'USD';
  totalAmountMinor: number;
  stores: readonly QuoteFingerprintStore[];
}

export function computeQuoteToken(input: QuoteFingerprintInput): string {
  const canonical = {
    v: 1,
    customerUserId: input.customerUserId,
    cartId: input.cartId.toLowerCase(),
    cartRevision: input.cartRevision,
    currency: input.currency,
    totalAmountMinor: input.totalAmountMinor,
    stores: [...input.stores]
      .sort((a, b) =>
        a.storeId.toLowerCase().localeCompare(b.storeId.toLowerCase()),
      )
      .map((store) => ({
        storeId: store.storeId.toLowerCase(),
        organizationId: store.organizationId,
        storeName: store.storeName,
        storeSlug: store.storeSlug,
        subtotalMinor: store.subtotalMinor,
        items: [...store.items]
          .sort((a, b) =>
            a.productId.toLowerCase().localeCompare(b.productId.toLowerCase()),
          )
          .map((item) => ({
            productId: item.productId.toLowerCase(),
            sku: item.sku,
            name: item.name,
            quantity: item.quantity,
            unitPriceMinor: item.unitPriceMinor,
            lineTotalMinor: item.lineTotalMinor,
          })),
      })),
  };

  const digest = createHash('sha256')
    .update(JSON.stringify(canonical), 'utf8')
    .digest('hex');

  return `qt_v1_${digest}`;
}

export function computeRequestFingerprint(quoteToken: string): string {
  return createHash('sha256')
    .update(JSON.stringify({ v: 1, quoteToken }), 'utf8')
    .digest('hex');
}

export function tokensMatch(expected: string, actual: string): boolean {
  const expectedBuf = Buffer.from(expected, 'utf8');
  const actualBuf = Buffer.from(actual, 'utf8');
  if (expectedBuf.length !== actualBuf.length) {
    return false;
  }
  return timingSafeEqual(expectedBuf, actualBuf);
}

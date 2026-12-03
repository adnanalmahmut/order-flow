export const SHOP = 'https://shop.orderflow.localhost:8443';
export const MERCHANT = 'https://merchant.orderflow.localhost:8443';
export const ADMIN = 'https://admin.orderflow.localhost:8443';
export const API = process.env.E2E_API_ORIGIN ?? 'http://localhost:4000';

/** A unique, valid address per test run (reserved .test TLD; mail is captured locally). */
export function uniqueEmail(label: string): string {
  return `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.test`;
}

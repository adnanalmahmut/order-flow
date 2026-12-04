import type { Route } from 'next';

/** Product URLs use the id (the API has no slug lookup); the slug is cosmetic. */
export function productPath(product: { id: string; slug: string }): Route {
  return `/products/${product.id}/${product.slug}` as Route;
}

export function storePath(slug: string): Route {
  return `/stores/${slug}` as Route;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string | undefined): value is string {
  return typeof value === 'string' && UUID.test(value);
}

/** The API accepts 1-120 characters; anything else means "no search". */
export function normalizeSearch(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length <= 120 ? trimmed : undefined;
}

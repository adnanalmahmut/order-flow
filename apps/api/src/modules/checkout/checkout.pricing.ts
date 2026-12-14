import type { CartLineSnapshot } from '../cart/cart.contract.js';
import type { CatalogFacade } from '../catalog/catalog.facade.js';
import type { StoresFacade } from '../stores/stores.facade.js';
import type { CreateStoreOrderInput } from '../orders/orders.contract.js';
import { CheckoutException } from './checkout.exception.js';
import type {
  QuoteFingerprintItem,
  QuoteFingerprintStore,
} from './checkout.fingerprint.js';

type SaleProduct = Awaited<ReturnType<CatalogFacade['saleProducts']>>[number];
type Availability = SaleProduct['saleStatus'] | 'insufficient_stock';
type PricedItem = QuoteFingerprintItem & { availability: Availability };
type StoreGroup = Omit<QuoteFingerprintStore, 'subtotalMinor' | 'items'> & {
  subtotal: bigint;
  items: PricedItem[];
};

function minorUnits(amount: bigint, label: string) {
  const value = Number(amount);
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(label + ' exceeds safe integer range');
  }
  return value;
}

function priceCart(
  lines: readonly CartLineSnapshot[],
  resolveProduct: (productId: string) => SaleProduct,
  availableStock?: ReadonlyMap<string, number>,
) {
  const groups = new Map<string, StoreGroup>();
  const reasons = new Set<Exclude<Availability, 'available'>>();
  let total = 0n;
  for (const { productId, quantity } of lines) {
    const product = resolveProduct(productId);
    // Quotes include unavailable lines at zero. Checkout checks stock under lock after matching the quote.
    let availability: Availability = product.saleStatus;
    if (
      availableStock &&
      availability === 'available' &&
      (availableStock.get(productId) ?? 0) < quantity
    ) {
      availability = 'insufficient_stock';
    }
    if (availability !== 'available') reasons.add(availability);
    const amount =
      availability === 'available'
        ? BigInt(product.priceMinor) * BigInt(quantity)
        : 0n;
    let group = groups.get(product.storeId);
    if (!group) {
      group = {
        storeId: product.storeId,
        organizationId: product.organizationId,
        storeName: product.storeName,
        storeSlug: product.storeSlug,
        subtotal: 0n,
        items: [],
      };
      groups.set(product.storeId, group);
    }
    group.items.push({
      productId: product.id,
      sku: product.sku,
      name: product.name,
      quantity,
      unitPriceMinor: product.priceMinor,
      lineTotalMinor: minorUnits(amount, 'Line total'),
      availability,
    });
    group.subtotal += amount;
    total += amount;
  }
  const stores = [...groups.values()]
    .sort((a, b) => a.storeId.localeCompare(b.storeId))
    .map(({ subtotal, items, ...store }) => ({
      ...store,
      subtotalMinor: minorUnits(subtotal, 'Store subtotal'),
      items: items.sort((a, b) => a.productId.localeCompare(b.productId)),
    }));
  return {
    stores,
    totalAmountMinor: minorUnits(total, 'Checkout total'),
    reasons: [...reasons],
  };
}

export function priceQuote(
  lines: readonly CartLineSnapshot[],
  products: readonly SaleProduct[],
  stock: ReadonlyMap<string, number>,
) {
  const byId = new Map(products.map((p) => [p.id, p]));
  return priceCart(
    lines,
    (id) => {
      const product = byId.get(id);
      if (!product) throw new Error('Cart product reference is invalid');
      return product;
    },
    stock,
  );
}

export function priceLockedCart(
  lines: readonly CartLineSnapshot[],
  stores: Awaited<ReturnType<StoresFacade['lockByIdsForCheckout']>>,
  products: Awaited<ReturnType<CatalogFacade['lockProductsForCheckout']>>,
) {
  const storesById = new Map(stores.map((store) => [store.id, store]));
  const productsById = new Map(
    products.map((product) => [product.id, product]),
  );
  return priceCart(lines, (id) => {
    const product = productsById.get(id);
    const store = product && storesById.get(product.storeId);
    if (
      !product ||
      !store ||
      store.status !== 'active' ||
      store.currency !== 'USD' ||
      product.status !== 'active' ||
      product.currency !== 'USD'
    ) {
      throw new CheckoutException('CHECKOUT_PRODUCT_UNAVAILABLE');
    }
    return {
      ...product,
      organizationId: store.organizationId,
      storeName: store.name,
      storeSlug: store.slug,
      saleStatus: 'available',
    };
  });
}

export function toStoreOrder(
  store: QuoteFingerprintStore,
): CreateStoreOrderInput {
  return {
    organizationId: store.organizationId,
    storeId: store.storeId,
    storeNameSnapshot: store.storeName,
    storeSlugSnapshot: store.storeSlug,
    subtotalMinor: store.subtotalMinor,
    items: store.items.map((item) => ({
      productId: item.productId,
      productNameSnapshot: item.name,
      skuSnapshot: item.sku,
      unitPriceMinor: item.unitPriceMinor,
      quantity: item.quantity,
      lineTotalMinor: item.lineTotalMinor,
    })),
  };
}

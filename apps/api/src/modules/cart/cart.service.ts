import { Injectable } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import type { z } from 'zod';
import type { DatabaseTransaction } from '../../infrastructure/database/database.types.js';
import { CatalogFacade } from '../catalog/catalog.facade.js';
import { InventoryFacade } from '../inventory/inventory.facade.js';
import { CartRepository } from './cart.repository.js';
import { CartException } from './cart.exception.js';
import type { cartGroupSchema } from './cart.schemas.js';

type Lines = Awaited<ReturnType<CartRepository['lines']>>;
type SaleProduct = Omit<
  Awaited<ReturnType<CatalogFacade['saleProducts']>>[number],
  'organizationId'
>;
type CartData = {
  products: Map<string, SaleProduct>;
  stock: Map<string, number>;
};
function availability(product: SaleProduct, stock: number, quantity: number) {
  return product.saleStatus === 'available' && stock < quantity
    ? 'insufficient_stock'
    : product.saleStatus;
}
export function cartView(id: string, lines: Lines, data: CartData) {
  const groups = new Map<string, z.infer<typeof cartGroupSchema>>();
  let cartTotalMinor = 0;
  for (const line of lines) {
    const product = data.products.get(line.productId);
    if (!product) throw new Error('Cart product reference is invalid');
    const status = availability(
      product,
      data.stock.get(line.productId) ?? 0,
      line.quantity,
    );
    const lineTotalMinor =
      status === 'available' ? product.priceMinor * line.quantity : 0;
    let group = groups.get(product.storeId);
    if (!group) {
      group = {
        storeId: product.storeId,
        storeName: product.storeName,
        storeSlug: product.storeSlug,
        items: [],
        subtotalMinor: 0,
      };
      groups.set(product.storeId, group);
    }
    group.items.push({
      id: line.id,
      productId: product.id,
      sku: product.sku,
      name: product.name,
      quantity: line.quantity,
      unitPriceMinor: product.priceMinor,
      lineTotalMinor,
      availability: status,
    });
    group.subtotalMinor += lineTotalMinor;
    cartTotalMinor += lineTotalMinor;
  }
  if (!Number.isSafeInteger(cartTotalMinor))
    throw new RangeError('Cart total exceeds safe integer range');
  return {
    id,
    currency: 'USD' as const,
    stores: [...groups.values()],
    cartTotalMinor,
  };
}

@Injectable()
export class CartService {
  constructor(
    private readonly repo: CartRepository,
    private readonly catalog: CatalogFacade,
    private readonly inventory: InventoryFacade,
    private readonly logger: PinoLogger,
  ) {}
  private async data(
    tx: DatabaseTransaction,
    ids: string[],
  ): Promise<CartData> {
    const products = await this.catalog.saleProducts(tx, ids);
    const stock = await this.inventory.available(tx, ids);
    return { products: new Map(products.map((p) => [p.id, p])), stock };
  }
  private async current(tx: DatabaseTransaction, id: string) {
    const lines = await this.repo.lines(tx, id);
    return cartView(
      id,
      lines,
      await this.data(
        tx,
        lines.map((line) => line.productId),
      ),
    );
  }
  read(userId: string) {
    return this.repo.withCart(userId, (tx, id) => this.current(tx, id));
  }
  async put(userId: string, productId: string, quantity: number) {
    const key = productId.toLowerCase();
    const { cart, changed } = await this.repo.withCart(
      userId,
      async (tx, id) => {
        const lines = await this.repo.lines(tx, id);
        const existing = lines.find((line) => line.productId === key);
        if (!existing && lines.length >= 100)
          throw new CartException('CART_ITEM_LIMIT');
        const ids = lines.map((line) => line.productId);
        if (!existing) ids.push(key);
        const data = await this.data(tx, ids);
        const product = data.products.get(key);
        if (!product || (!existing && product.saleStatus !== 'available'))
          throw new CartException('CART_PRODUCT_NOT_FOUND');
        if (
          availability(product, data.stock.get(key) ?? 0, quantity) !==
          'available'
        )
          throw new CartException('CART_PRODUCT_UNAVAILABLE');
        if (existing?.quantity === quantity)
          return { cart: cartView(id, lines, data), changed: false };
        const occupied = new Set(lines.map((line) => line.slot));
        let slot = existing?.slot ?? 1;
        if (!existing) {
          while (occupied.has(slot)) slot++;
        }
        await this.repo.put(tx, id, key, quantity, slot);
        return {
          cart: cartView(id, await this.repo.lines(tx, id), data),
          changed: true,
        };
      },
    );
    if (changed)
      this.logger.info({
        event: 'cart_item_set',
        cartId: cart.id,
        productId: key,
      });
    return cart;
  }
  async remove(userId: string, productId?: string) {
    const { cart, changed } = await this.repo.withCart(
      userId,
      async (tx, id) => {
        const changed = await this.repo.remove(tx, id, productId);
        return { cart: await this.current(tx, id), changed };
      },
    );
    if (changed)
      this.logger.info({
        event: productId ? 'cart_item_removed' : 'cart_cleared',
        cartId: cart.id,
      });
    return cart;
  }
}

import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';
import { ApiException } from '../../common/exceptions/api.exception.js';
import { checkoutConfig } from '../../config/index.js';
import { hasDatabaseCode } from '../../infrastructure/database/database-errors.js';
import type { DatabaseTransaction } from '../../infrastructure/database/database.types.js';
import { CartFacade } from '../cart/cart.facade.js';
import { CatalogFacade } from '../catalog/catalog.facade.js';
import { InventoryFacade } from '../inventory/inventory.facade.js';
import { MessagingFacade } from '../messaging/messaging.facade.js';
import type {
  CheckoutDetail,
  CheckoutStatus,
  LockedCheckout,
} from '../orders/orders.contract.js';
import { OrdersFacade } from '../orders/orders.facade.js';
import { StoresFacade } from '../stores/stores.facade.js';
import type {
  ConfirmPaidCheckoutInput,
  ConfirmPaidCheckoutResult,
} from './checkout.contract.js';
import { CheckoutException } from './checkout.exception.js';
import {
  computeQuoteToken,
  computeRequestFingerprint,
  tokensMatch,
} from './checkout.fingerprint.js';
import {
  CheckoutRepository,
  type CustomerEligibility,
} from './checkout.repository.js';
import {
  annotateActiveSpan,
  SPAN,
  Traced,
} from '../../infrastructure/observability/telemetry.tracing.js';
import { afterCommit } from '../../infrastructure/database/transaction-retry.js';
import { Metrics } from '../../infrastructure/observability/telemetry.metrics.js';

type QuoteReason =
  | 'empty_cart'
  | 'product_unavailable'
  | 'store_unavailable'
  | 'insufficient_stock';

type QuoteAvailability =
  | 'available'
  | 'insufficient_stock'
  | 'store_unavailable'
  | 'product_unavailable';

function assertCustomerEligible(account: CustomerEligibility | null): void {
  const isBanned =
    account?.banned === true &&
    (!account.banExpires || account.banExpires > account.dbNow);
  if (!account || !account.emailVerified || isBanned) {
    throw new CheckoutException('CHECKOUT_CUSTOMER_INELIGIBLE');
  }
}

function toCreationSnapshot(detail: CheckoutDetail): CheckoutDetail {
  return {
    ...detail,
    status: 'pending_payment',
    confirmedAt: null,
    cancelledAt: null,
    expiredAt: null,
    updatedAt: detail.createdAt,
  };
}

function hasConstraint(error: unknown, name: string): boolean {
  let current = error;
  for (
    let depth = 0;
    depth < 5 && current && typeof current === 'object';
    depth++
  ) {
    if ('constraint' in current && current.constraint === name) {
      return true;
    }
    current = 'cause' in current ? current.cause : undefined;
  }
  return false;
}

@Injectable()
export class CheckoutService {
  constructor(
    @Inject(checkoutConfig.KEY)
    private readonly config: ConfigType<typeof checkoutConfig>,
    private readonly repository: CheckoutRepository,
    private readonly cart: CartFacade,
    private readonly stores: StoresFacade,
    private readonly catalog: CatalogFacade,
    private readonly inventory: InventoryFacade,
    private readonly orders: OrdersFacade,
    private readonly messaging: MessagingFacade,
    private readonly logger: PinoLogger,
  ) {}

  /** Read-only expiration backlog snapshot for telemetry. */
  observeExpirationBacklog(cap: number) {
    return this.orders.observeExpirationBacklog(this.repository.executor, cap);
  }

  async quote(customerUserId: string) {
    const account = await this.repository.readCustomerEligibility(
      this.repository.executor,
      customerUserId,
    );
    assertCustomerEligible(account);

    const snapshot = await this.cart.readSnapshot(
      this.repository.executor,
      customerUserId,
    );

    if (!snapshot || snapshot.lines.length === 0) {
      return {
        eligible: false,
        reasons: ['empty_cart' as const],
        currency: 'USD' as const,
        cartId: snapshot?.id ?? null,
        cartRevision: snapshot?.revision ?? 0,
        stores: [],
        totalAmountMinor: 0,
        quoteToken: null,
      };
    }

    const productIds = snapshot.lines.map((line) => line.productId);
    const [saleProducts, availableStock] = await Promise.all([
      this.catalog.saleProducts(this.repository.executor, productIds),
      this.inventory.available(this.repository.executor, productIds),
    ]);

    const productsById = new Map(saleProducts.map((p) => [p.id, p]));
    const reasonSet = new Set<QuoteReason>();

    const storeGroups = new Map<
      string,
      {
        storeId: string;
        organizationId: string;
        storeName: string;
        storeSlug: string;
        subtotalMinorBigInt: bigint;
        items: Array<{
          productId: string;
          sku: string;
          name: string;
          quantity: number;
          unitPriceMinor: number;
          lineTotalMinor: number;
          availability: QuoteAvailability;
        }>;
      }
    >();

    let totalBigInt = 0n;

    for (const line of snapshot.lines) {
      const product = productsById.get(line.productId);
      if (!product) {
        throw new Error('Cart product reference is invalid');
      }

      const stock = availableStock.get(line.productId) ?? 0;
      let lineAvailability: QuoteAvailability = product.saleStatus;
      if (lineAvailability === 'available' && stock < line.quantity) {
        lineAvailability = 'insufficient_stock';
      }

      if (lineAvailability !== 'available') {
        reasonSet.add(lineAvailability);
      }

      const lineTotalBigInt =
        lineAvailability === 'available'
          ? BigInt(product.priceMinor) * BigInt(line.quantity)
          : 0n;
      const lineTotalMinor = Number(lineTotalBigInt);
      if (!Number.isSafeInteger(lineTotalMinor)) {
        throw new RangeError('Line total exceeds safe integer range');
      }

      let group = storeGroups.get(product.storeId);
      if (!group) {
        group = {
          storeId: product.storeId,
          organizationId: product.organizationId,
          storeName: product.storeName,
          storeSlug: product.storeSlug,
          subtotalMinorBigInt: 0n,
          items: [],
        };
        storeGroups.set(product.storeId, group);
      }

      group.items.push({
        productId: product.id,
        sku: product.sku,
        name: product.name,
        quantity: line.quantity,
        unitPriceMinor: product.priceMinor,
        lineTotalMinor,
        availability: lineAvailability,
      });
      group.subtotalMinorBigInt += lineTotalBigInt;
      totalBigInt += lineTotalBigInt;
    }

    const sortedStores = [...storeGroups.values()]
      .sort((a, b) => a.storeId.localeCompare(b.storeId))
      .map((group) => {
        const subtotalMinor = Number(group.subtotalMinorBigInt);
        if (!Number.isSafeInteger(subtotalMinor)) {
          throw new RangeError('Store subtotal exceeds safe integer range');
        }
        return {
          storeId: group.storeId,
          organizationId: group.organizationId,
          storeName: group.storeName,
          storeSlug: group.storeSlug,
          subtotalMinor,
          items: group.items
            .slice()
            .sort((a, b) => a.productId.localeCompare(b.productId)),
        };
      });

    const totalAmountMinor = Number(totalBigInt);
    if (!Number.isSafeInteger(totalAmountMinor)) {
      throw new RangeError('Checkout total exceeds safe integer range');
    }

    const eligible = reasonSet.size === 0;
    const quoteToken = eligible
      ? computeQuoteToken({
          customerUserId,
          cartId: snapshot.id,
          cartRevision: snapshot.revision,
          currency: 'USD',
          totalAmountMinor,
          stores: sortedStores,
        })
      : null;

    return {
      eligible,
      reasons: [...reasonSet],
      currency: 'USD' as const,
      cartId: snapshot.id,
      cartRevision: snapshot.revision,
      stores: sortedStores.map(({ organizationId: _org, ...rest }) => rest),
      totalAmountMinor,
      quoteToken,
    };
  }

  @Traced(SPAN.checkoutCreate)
  async create(
    customerUserId: string,
    idempotencyKey: string,
    quoteToken: string,
    requestId?: string,
  ): Promise<CheckoutDetail> {
    const startedAt = Date.now();
    const requestFingerprint = computeRequestFingerprint(quoteToken);

    const { checkout, created } = await this.repository.transactionWithRetry(
      async (tx) => {
        // 1. Lock the customer's cart row before checking idempotency or reading lines.
        const lockedCart = await this.cart.lockForCheckout(tx, customerUserId);

        // 2-4. Idempotency check (after cart lock so concurrent identical requests serialize cleanly).
        const existing = await this.orders.findByIdempotencyKey(
          tx,
          customerUserId,
          idempotencyKey,
        );
        if (existing) {
          if (!tokensMatch(existing.requestFingerprint, requestFingerprint)) {
            throw new CheckoutException('CHECKOUT_IDEMPOTENCY_CONFLICT');
          }
          return {
            checkout: toCreationSnapshot(existing),
            created: false,
          };
        }

        const account = await this.repository.readCustomerEligibility(
          tx,
          customerUserId,
          true,
        );
        assertCustomerEligible(account);

        // 5-6. Reject empty cart.
        if (lockedCart.lines.length === 0) {
          throw new CheckoutException('CHECKOUT_EMPTY_CART');
        }

        const productIds = lockedCart.lines.map((line) => line.productId);
        const candidateStoreIds = await this.catalog.productStoreIds(
          tx,
          productIds,
        );

        // 7-8. Lock participating stores and products in deterministic ID order (FOR SHARE).
        const lockedStores = await this.stores.lockByIdsForCheckout(
          tx,
          candidateStoreIds,
        );
        const lockedProducts = await this.catalog.lockProductsForCheckout(
          tx,
          productIds,
        );

        const storesById = new Map(lockedStores.map((s) => [s.id, s]));
        const productsById = new Map(lockedProducts.map((p) => [p.id, p]));

        // 9-11. Revalidate eligibility, recalculate authoritative prices & fingerprint.
        const groupedStores = new Map<
          string,
          {
            organizationId: string;
            storeId: string;
            storeName: string;
            storeSlug: string;
            subtotalBigInt: bigint;
            items: Array<{
              productId: string;
              sku: string;
              name: string;
              quantity: number;
              unitPriceMinor: number;
              lineTotalMinor: number;
            }>;
          }
        >();

        let totalBigInt = 0n;

        for (const line of lockedCart.lines) {
          const product = productsById.get(line.productId);
          const store = product ? storesById.get(product.storeId) : undefined;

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

          const lineTotalBigInt =
            BigInt(product.priceMinor) * BigInt(line.quantity);
          const lineTotalMinor = Number(lineTotalBigInt);
          if (!Number.isSafeInteger(lineTotalMinor)) {
            throw new RangeError('Line total exceeds safe integer range');
          }

          let group = groupedStores.get(store.id);
          if (!group) {
            group = {
              organizationId: store.organizationId,
              storeId: store.id,
              storeName: store.name,
              storeSlug: store.slug,
              subtotalBigInt: 0n,
              items: [],
            };
            groupedStores.set(store.id, group);
          }

          group.items.push({
            productId: product.id,
            sku: product.sku,
            name: product.name,
            quantity: line.quantity,
            unitPriceMinor: product.priceMinor,
            lineTotalMinor,
          });
          group.subtotalBigInt += lineTotalBigInt;
          totalBigInt += lineTotalBigInt;
        }

        const totalAmountMinor = Number(totalBigInt);
        if (!Number.isSafeInteger(totalAmountMinor)) {
          throw new RangeError('Checkout total exceeds safe integer range');
        }

        const canonicalStores = [...groupedStores.values()]
          .sort((a, b) => a.storeId.localeCompare(b.storeId))
          .map((group) => {
            const subtotalMinor = Number(group.subtotalBigInt);
            if (!Number.isSafeInteger(subtotalMinor)) {
              throw new RangeError('Store subtotal exceeds safe integer range');
            }
            return {
              storeId: group.storeId,
              organizationId: group.organizationId,
              storeName: group.storeName,
              storeSlug: group.storeSlug,
              subtotalMinor,
              items: group.items
                .slice()
                .sort((a, b) => a.productId.localeCompare(b.productId)),
            };
          });

        const expectedQuoteToken = computeQuoteToken({
          customerUserId,
          cartId: lockedCart.id,
          cartRevision: lockedCart.revision,
          currency: 'USD',
          totalAmountMinor,
          stores: canonicalStores,
        });

        if (!tokensMatch(expectedQuoteToken, quoteToken)) {
          throw new CheckoutException('CHECKOUT_QUOTE_CHANGED');
        }

        // 12-13. Lock inventory rows in product_id ASC order and validate stock.
        const stockItems = canonicalStores.flatMap((store) =>
          store.items.map((item) => ({
            productId: item.productId,
            organizationId: store.organizationId,
            storeId: store.storeId,
            quantity: item.quantity,
          })),
        );

        try {
          await this.inventory.lockAndCheckAvailability(tx, stockItems);
        } catch (error) {
          if (
            error instanceof ApiException &&
            (error.getResponse() as { code?: string }).code ===
              'INVENTORY_INSUFFICIENT_STOCK'
          ) {
            // Business decline (not a committed transition): counted per attempt.
            Metrics.inventoryOutcome('rejected');
            throw new CheckoutException('CHECKOUT_INSUFFICIENT_STOCK');
          }
          throw error;
        }

        // 14-16. Compute DB deadline and persist pending checkout aggregate.
        const dbNow = await this.orders.readDatabaseTime(tx);
        const reservationExpiresAt = new Date(
          dbNow.getTime() + this.config.reservationTtlMinutes * 60_000,
        );

        let createdCheckout: CheckoutDetail;
        try {
          createdCheckout = await this.orders.createPendingCheckout(tx, {
            customerUserId,
            sourceCartId: lockedCart.id,
            sourceCartRevision: lockedCart.revision,
            idempotencyKey,
            requestFingerprint,
            totalAmountMinor,
            currency: 'USD',
            reservationExpiresAt,
            createdAt: dbNow,
            storeOrders: canonicalStores.map((store) => ({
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
            })),
          });
        } catch (error) {
          if (hasDatabaseCode(error, '23505')) {
            if (hasConstraint(error, 'checkout_source_cart_revision_unique')) {
              throw new CheckoutException('CHECKOUT_QUOTE_CHANGED');
            }
            if (hasConstraint(error, 'checkout_customer_idempotency_key')) {
              throw new CheckoutException('CHECKOUT_IDEMPOTENCY_CONFLICT');
            }
          }
          throw error;
        }

        // 17. Reserve all required inventory inside the same transaction.
        const orderItems = createdCheckout.storeOrders.flatMap(
          (storeOrder) => storeOrder.items,
        );
        try {
          await this.inventory.reserveForCheckout(tx, {
            checkoutId: createdCheckout.id,
            actorUserId: customerUserId,
            items: orderItems.map((item) => ({
              orderItemId: item.id,
              productId: item.productId,
              organizationId: item.organizationId,
              storeId: item.storeId,
              quantity: item.quantity,
            })),
          });
        } catch (error) {
          if (
            error instanceof ApiException &&
            (error.getResponse() as { code?: string }).code ===
              'INVENTORY_INSUFFICIENT_STOCK'
          ) {
            // Business decline (not a committed transition): counted per attempt.
            Metrics.inventoryOutcome('rejected');
            throw new CheckoutException('CHECKOUT_INSUFFICIENT_STOCK');
          }
          throw error;
        }

        // 18. Clear the cart, advance its revision, and enqueue delayed expiration in the same transaction.
        await this.cart.clearInTransaction(tx, lockedCart.id);
        await this.messaging.publishInTx(
          tx,
          {
            eventType: 'checkout.created.v1',
            aggregateType: 'checkout',
            aggregateId: createdCheckout.id,
            payload: {
              checkoutId: createdCheckout.id,
              customerUserId: createdCheckout.customerUserId,
              totalAmountMinor: createdCheckout.totalAmountMinor,
              currency: 'USD',
              reservationExpiresAt: createdCheckout.reservationExpiresAt,
            },
            correlationId: requestId ?? null,
          },
          {
            occurredAt: dbNow,
            availableAtByConsumer: {
              'checkout.expiration': reservationExpiresAt,
            },
          },
        );

        return { checkout: createdCheckout, created: true };
      },
    );

    annotateActiveSpan({
      'orderflow.checkout.id': checkout.id,
      // Idempotent replays return the original checkout without a new transition.
      'orderflow.checkout.outcome': created ? 'created' : 'replayed',
    });

    if (created) {
      // The transaction has committed; idempotent replays are not counted.
      Metrics.checkoutTransition('created');
      Metrics.inventoryOutcome('reserved');
      this.logger.info({
        event: 'checkout_created',
        checkoutId: checkout.id,
        requestId,
        customerUserId,
        storeCount: checkout.storeOrders.length,
        totalAmountMinor: checkout.totalAmountMinor,
        outcome: 'created',
        durationMs: Date.now() - startedAt,
      });
    }

    return checkout;
  }

  @Traced(
    SPAN.checkoutCancel,
    (_customerUserId: string, checkoutId: string) => ({
      'orderflow.checkout.id': checkoutId,
    }),
  )
  async cancel(
    customerUserId: string,
    checkoutId: string,
    requestId?: string,
  ): Promise<CheckoutDetail> {
    const startedAt = Date.now();

    const { checkout, outcome } = await this.repository.transactionWithRetry(
      async (tx) => {
        const locked = await this.orders.lockCheckout(tx, checkoutId);
        if (!locked || locked.customerUserId !== customerUserId) {
          throw new CheckoutException('CHECKOUT_NOT_FOUND');
        }

        if (locked.status === 'cancelled') {
          const current = await this.orders.readCheckoutDetail(tx, locked.id);
          return { checkout: current!, outcome: 'already_cancelled' as const };
        }

        if (locked.status === 'confirmed') {
          throw new CheckoutException('CHECKOUT_INVALID_STATE');
        }

        if (locked.status === 'expired') {
          throw new CheckoutException('CHECKOUT_EXPIRED');
        }

        if (locked.reservationExpiresAt <= locked.dbNow) {
          const expired = await this.expireLockedPendingCheckoutInTx(
            tx,
            locked,
            requestId ?? null,
          );
          return { checkout: expired, outcome: 'expired' as const };
        }

        await this.inventory.releaseForCheckout(tx, locked.id, customerUserId);
        const cancelled = await this.orders.transitionStatus(
          tx,
          locked.id,
          'cancelled',
          locked.dbNow,
        );
        await this.messaging.publishInTx(
          tx,
          {
            eventType: 'checkout.cancelled.v1',
            aggregateType: 'checkout',
            aggregateId: locked.id,
            payload: {
              checkoutId: locked.id,
              customerUserId: locked.customerUserId,
              cancelledAt: cancelled.cancelledAt ?? locked.dbNow.toISOString(),
            },
            correlationId: requestId ?? null,
          },
          { occurredAt: locked.dbNow },
        );
        return { checkout: cancelled, outcome: 'cancelled' as const };
      },
    );

    annotateActiveSpan({ 'orderflow.checkout.outcome': outcome });

    if (outcome === 'cancelled') {
      Metrics.checkoutTransition('cancelled');
      Metrics.inventoryOutcome('released');
      this.logger.info({
        event: 'checkout_cancelled',
        checkoutId: checkout.id,
        requestId,
        customerUserId,
        outcome: 'cancelled',
        durationMs: Date.now() - startedAt,
      });
    } else if (outcome === 'expired') {
      this.logger.info({
        event: 'checkout_expired',
        checkoutId: checkout.id,
        requestId,
        customerUserId,
        outcome: 'expired_on_cancel',
        durationMs: Date.now() - startedAt,
      });
    }

    return checkout;
  }

  @Traced(
    SPAN.checkoutConfirm,
    (_tx: DatabaseTransaction, input: ConfirmPaidCheckoutInput) => ({
      'orderflow.checkout.id': input.checkoutId,
    }),
  )
  async confirmPaidCheckout(
    tx: DatabaseTransaction,
    input: ConfirmPaidCheckoutInput,
  ): Promise<ConfirmPaidCheckoutResult> {
    const locked = await this.orders.lockCheckout(tx, input.checkoutId);
    if (!locked) {
      throw new CheckoutException('CHECKOUT_NOT_FOUND');
    }

    if (
      locked.totalAmountMinor !== input.expectedAmountMinor ||
      locked.currency !== input.expectedCurrency
    ) {
      throw new CheckoutException('CHECKOUT_INVALID_STATE');
    }

    if (locked.status === 'confirmed') {
      return {
        checkoutId: locked.id,
        status: 'confirmed',
        changed: false,
        totalAmountMinor: locked.totalAmountMinor,
        currency: 'USD',
        confirmedAt: locked.confirmedAt!.toISOString(),
      };
    }

    if (locked.status === 'expired') {
      throw new CheckoutException('CHECKOUT_EXPIRED');
    }

    if (locked.status === 'cancelled') {
      throw new CheckoutException('CHECKOUT_INVALID_STATE');
    }

    if (locked.reservationExpiresAt <= locked.dbNow) {
      throw new CheckoutException('CHECKOUT_EXPIRED');
    }

    const updated = await tx.transaction(async (sp) => {
      await this.inventory.consumeForCheckout(
        sp,
        locked.id,
        input.actorUserId ?? null,
      );
      const decisionAt = await this.orders.readDatabaseTime(sp);
      if (locked.reservationExpiresAt <= decisionAt) {
        throw new CheckoutException('CHECKOUT_EXPIRED');
      }
      try {
        const confirmed = await this.orders.transitionStatus(
          sp,
          locked.id,
          'confirmed',
          decisionAt,
        );
        // Consumption and confirmation commit together with the payment
        // transaction; nothing is counted if it rolls back.
        afterCommit(() => {
          Metrics.checkoutTransition('confirmed');
          Metrics.inventoryOutcome('consumed');
        });
        return confirmed;
      } catch (error) {
        if (
          error instanceof ApiException &&
          (error.getResponse() as { code?: string }).code ===
            'ORDER_INVALID_TRANSITION'
        ) {
          const latest = await this.orders.lockCheckout(sp, locked.id);
          if (
            latest &&
            latest.status === 'pending_payment' &&
            latest.reservationExpiresAt <= latest.dbNow
          ) {
            throw new CheckoutException('CHECKOUT_EXPIRED');
          }
        }
        throw error;
      }
    });

    return {
      checkoutId: updated.id,
      status: 'confirmed',
      changed: true,
      totalAmountMinor: updated.totalAmountMinor,
      currency: 'USD',
      confirmedAt: updated.confirmedAt!,
    };
  }

  async expireLockedPendingCheckoutInTx(
    tx: DatabaseTransaction,
    locked: LockedCheckout,
    correlationId: string | null = null,
  ): Promise<CheckoutDetail> {
    await this.inventory.releaseForCheckout(tx, locked.id, null);
    const expired = await this.orders.transitionStatus(
      tx,
      locked.id,
      'expired',
      locked.dbNow,
    );
    await this.messaging.publishInTx(
      tx,
      {
        eventType: 'checkout.expired.v1',
        aggregateType: 'checkout',
        aggregateId: locked.id,
        payload: {
          checkoutId: locked.id,
          customerUserId: locked.customerUserId,
          expiredAt: expired.expiredAt ?? locked.dbNow.toISOString(),
        },
        correlationId,
      },
      { occurredAt: locked.dbNow },
    );
    const latenessMs = Math.max(
      0,
      locked.dbNow.getTime() - locked.reservationExpiresAt.getTime(),
    );
    afterCommit(() => {
      Metrics.checkoutTransition('expired');
      Metrics.inventoryOutcome('released');
      Metrics.checkoutExpired(latenessMs);
    });
    return expired;
  }

  @Traced(
    SPAN.checkoutExpire,
    (_tx: DatabaseTransaction, checkoutId: string) => ({
      'orderflow.checkout.id': checkoutId,
    }),
  )
  async expireCheckoutInTx(
    tx: DatabaseTransaction,
    checkoutId: string,
    correlationId: string | null = null,
  ): Promise<
    | { outcome: 'not_found' }
    | { outcome: 'noop'; status: CheckoutStatus }
    | { outcome: 'reschedule'; availableAt: Date }
    | { outcome: 'expired'; checkout: CheckoutDetail }
  > {
    const locked = await this.orders.lockCheckout(tx, checkoutId);
    if (!locked) {
      return { outcome: 'not_found' };
    }
    if (locked.status !== 'pending_payment') {
      return { outcome: 'noop', status: locked.status };
    }
    if (locked.reservationExpiresAt > locked.dbNow) {
      return {
        outcome: 'reschedule',
        availableAt: locked.reservationExpiresAt,
      };
    }

    const expired = await this.expireLockedPendingCheckoutInTx(
      tx,
      locked,
      correlationId,
    );
    return { outcome: 'expired', checkout: expired };
  }

  async expireCheckoutIfPastDeadline(
    tx: DatabaseTransaction,
    checkoutId: string,
  ) {
    const result = await this.expireCheckoutInTx(tx, checkoutId);
    if (result.outcome === 'not_found') {
      throw new CheckoutException('CHECKOUT_NOT_FOUND');
    }
    if (result.outcome === 'expired') {
      return {
        checkoutId: result.checkout.id,
        status: 'expired' as const,
        expiredNow: true,
      };
    }
    if (result.outcome === 'reschedule') {
      return {
        checkoutId,
        status: 'pending_payment' as const,
        expiredNow: false,
      };
    }

    return {
      checkoutId,
      status: result.status,
      expiredNow: false,
    };
  }

  logCheckoutConfirmed(context: {
    checkoutId: string;
    requestId?: string;
    actorUserId?: string | null;
    totalAmountMinor: number;
    durationMs?: number;
  }): void {
    this.logger.info({
      event: 'checkout_confirmed',
      checkoutId: context.checkoutId,
      requestId: context.requestId,
      actorUserId: context.actorUserId ?? null,
      totalAmountMinor: context.totalAmountMinor,
      outcome: 'confirmed',
      durationMs: context.durationMs,
    });
  }
}

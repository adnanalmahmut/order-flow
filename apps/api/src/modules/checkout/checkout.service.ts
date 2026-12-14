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
import {
  priceQuote,
  priceLockedCart,
  toStoreOrder,
} from './checkout.pricing.js';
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

function rethrowInventoryError(error: unknown): never {
  if (
    error instanceof ApiException &&
    (error.getResponse() as { code?: string }).code ===
      'INVENTORY_INSUFFICIENT_STOCK'
  ) {
    // Count this decline per attempt even though the transaction rolls back.
    Metrics.inventoryOutcome('rejected');
    throw new CheckoutException('CHECKOUT_INSUFFICIENT_STOCK');
  }
  throw error;
}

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

    const { stores, totalAmountMinor, reasons } = priceQuote(
      snapshot.lines,
      saleProducts,
      availableStock,
    );
    const eligible = reasons.length === 0;
    const quoteToken = eligible
      ? computeQuoteToken({
          customerUserId,
          cartId: snapshot.id,
          cartRevision: snapshot.revision,
          currency: 'USD',
          totalAmountMinor,
          stores,
        })
      : null;

    return {
      eligible,
      reasons,
      currency: 'USD' as const,
      cartId: snapshot.id,
      cartRevision: snapshot.revision,
      stores: stores.map(({ organizationId: _org, ...rest }) => rest),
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
        // The cart lock serializes concurrent replays before the idempotency lookup.
        const lockedCart = await this.cart.lockForCheckout(tx, customerUserId);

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

        if (lockedCart.lines.length === 0) {
          throw new CheckoutException('CHECKOUT_EMPTY_CART');
        }

        const productIds = lockedCart.lines.map((line) => line.productId);
        const candidateStoreIds = await this.catalog.productStoreIds(
          tx,
          productIds,
        );

        // Lock stores before products, then inventory. Each batch locks in ID order.
        const lockedStores = await this.stores.lockByIdsForCheckout(
          tx,
          candidateStoreIds,
        );
        const lockedProducts = await this.catalog.lockProductsForCheckout(
          tx,
          productIds,
        );

        const { stores: canonicalStores, totalAmountMinor } = priceLockedCart(
          lockedCart.lines,
          lockedStores,
          lockedProducts,
        );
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
          rethrowInventoryError(error);
        }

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
            storeOrders: canonicalStores.map(toStoreOrder),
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
          rethrowInventoryError(error);
        }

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

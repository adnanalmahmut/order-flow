import { Injectable } from '@nestjs/common';
import type { DatabaseTransaction } from '../../infrastructure/database/database.types.js';
import type { ConfirmPaidCheckoutInput } from './checkout.contract.js';
import { CheckoutExpirationService } from './checkout-expiration.service.js';
import { CheckoutService } from './checkout.service.js';

@Injectable()
export class CheckoutFacade {
  constructor(
    private readonly service: CheckoutService,
    private readonly expiration: CheckoutExpirationService,
  ) {}

  /**
   * Internal boundary for future verified payment confirmation.
   * Callers must execute payment verification before invoking this method
   * and share the same PostgreSQL transaction executor.
   */
  confirmPaidCheckout(
    tx: DatabaseTransaction,
    input: ConfirmPaidCheckoutInput,
  ) {
    return this.service.confirmPaidCheckout(tx, input);
  }

  /** Read-only expiration backlog snapshot for telemetry. */
  observeExpirationBacklog(cap: number) {
    return this.service.observeExpirationBacklog(cap);
  }

  expireCheckoutIfPastDeadline(tx: DatabaseTransaction, checkoutId: string) {
    return this.service.expireCheckoutIfPastDeadline(tx, checkoutId);
  }

  logCheckoutConfirmed(context: {
    checkoutId: string;
    requestId?: string;
    actorUserId?: string | null;
    totalAmountMinor: number;
    durationMs?: number;
  }) {
    this.service.logCheckoutConfirmed(context);
  }

  processExpirationDelivery(deliveryId: string, expectedGeneration: number) {
    return this.expiration.processExpirationDelivery(
      deliveryId,
      expectedGeneration,
    );
  }

  runExpirationRepairSweep(maxBatch?: number) {
    return this.expiration.runSweep(maxBatch);
  }
}

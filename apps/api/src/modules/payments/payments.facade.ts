import { Injectable } from '@nestjs/common';
import type { PaymentWorkKind } from '../../infrastructure/queue/queue.contracts.js';
import { PaymentReconciliationService } from './payment-reconciliation.service.js';
import { PaymentsService } from './payments.service.js';

@Injectable()
export class PaymentsFacade {
  constructor(
    private readonly payments: PaymentsService,
    private readonly reconciliation: PaymentReconciliationService,
  ) {}

  processCheckoutLifecycleDelivery(
    deliveryId: string,
    expectedGeneration: number,
  ) {
    return this.payments.processCheckoutLifecycleDelivery(
      deliveryId,
      expectedGeneration,
    );
  }

  async processPaymentWork(
    workKind: PaymentWorkKind,
    recordId: string,
  ): Promise<boolean> {
    switch (workKind) {
      case 'process_provider_event':
        return this.reconciliation.processProviderEventById(recordId);
      case 'execute_gateway_operation':
        return this.reconciliation.executeGatewayOperationById(recordId);
      case 'reconcile_payment':
        return this.reconciliation.reconcilePaymentById(recordId);
      case 'reconcile_refund':
        return this.reconciliation.reconcileRefundByPaymentId(recordId);
      case 'verify_admin_request':
        return this.reconciliation.verifyAdminRequestById(recordId);
    }
  }

  /** Read-only payment backlog snapshot for telemetry. */
  observeBacklog(cap: number) {
    return this.payments.observeBacklog(cap);
  }

  /** Validated database guards for financial uniqueness invariants. */
  observeInvariantGuards() {
    return this.payments.observeInvariantGuards();
  }

  scheduleDuePaymentWork(maxBatch?: number): Promise<number> {
    return this.reconciliation.scheduleDuePaymentWork(maxBatch);
  }

  runReconciliationSweep(maxBatch?: number): Promise<number> {
    return this.reconciliation.runSweep(maxBatch);
  }
}

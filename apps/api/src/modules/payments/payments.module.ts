import { Module } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { paymentsConfig } from '../../config/index.js';
import { CheckoutModule } from '../checkout/checkout.module.js';
import { OrdersModule } from '../orders/orders.module.js';
import {
  DisabledPaymentGateway,
  PAYMENT_GATEWAY,
} from './gateways/payment-gateway.contract.js';
import {
  SIMULATED_GATEWAY_STORE,
  SimulatedGatewayStore,
  SimulatedPaymentGateway,
} from './gateways/simulated.gateway.js';
import { PaymentOperationsService } from './payment-operations.service.js';
import { PaymentReconciliationService } from './payment-reconciliation.service.js';
import { PaymentRefundsService } from './payment-refunds.service.js';
import {
  AdminPaymentsController,
  CustomerPaymentsController,
} from './payments.controller.js';
import { PaymentsRepository } from './payments.repository.js';
import { PaymentsService } from './payments.service.js';

@Module({
  imports: [OrdersModule, CheckoutModule],
  controllers: [CustomerPaymentsController, AdminPaymentsController],
  providers: [
    {
      provide: SIMULATED_GATEWAY_STORE,
      inject: [paymentsConfig.KEY],
      useFactory: (config: ConfigType<typeof paymentsConfig>) =>
        new SimulatedGatewayStore(config.simulatedScope),
    },
    {
      provide: PAYMENT_GATEWAY,
      inject: [paymentsConfig.KEY, SIMULATED_GATEWAY_STORE],
      useFactory: (
        config: ConfigType<typeof paymentsConfig>,
        simulatedStore: SimulatedGatewayStore,
      ) =>
        config.provider === 'simulated'
          ? new SimulatedPaymentGateway(simulatedStore)
          : new DisabledPaymentGateway(),
    },
    PaymentsRepository,
    PaymentOperationsService,
    PaymentRefundsService,
    PaymentsService,
    PaymentReconciliationService,
  ],
})
export class PaymentsModule {}

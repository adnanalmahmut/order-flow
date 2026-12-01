import { Module } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import Stripe from 'stripe';
import { paymentsConfig } from '../../config/index.js';
import { CheckoutCoreModule } from '../checkout/checkout.module.js';
import { OrdersCoreModule } from '../orders/orders.module.js';
import {
  DisabledPaymentGateway,
  PAYMENT_GATEWAY,
} from './gateways/payment-gateway.contract.js';
import {
  SIMULATED_GATEWAY_STORE,
  SimulatedGatewayStore,
  SimulatedPaymentGateway,
} from './gateways/simulated.gateway.js';
import {
  STRIPE_API_VERSION,
  STRIPE_CLIENT,
  StripePaymentGateway,
} from './gateways/stripe.gateway.js';
import { PaymentOperationsService } from './payment-operations.service.js';
import { PaymentReconciliationService } from './payment-reconciliation.service.js';
import { PaymentRefundsService } from './payment-refunds.service.js';
import {
  AdminPaymentsController,
  CustomerPaymentsController,
} from './payments.controller.js';
import { PaymentsRepository } from './payments.repository.js';
import { PaymentsService } from './payments.service.js';
import { StripeWebhookController } from './stripe-webhook.controller.js';

@Module({
  imports: [OrdersCoreModule, CheckoutCoreModule],
  providers: [
    {
      provide: SIMULATED_GATEWAY_STORE,
      inject: [paymentsConfig.KEY],
      useFactory: (config: ConfigType<typeof paymentsConfig>) =>
        new SimulatedGatewayStore(config.simulatedScope),
    },
    {
      provide: STRIPE_CLIENT,
      inject: [paymentsConfig.KEY],
      useFactory: (config: ConfigType<typeof paymentsConfig>) =>
        config.provider === 'stripe_test' && config.stripeSecretKey
          ? new Stripe(config.stripeSecretKey, {
              apiVersion: STRIPE_API_VERSION,
              timeout: config.providerTimeoutMs,
              maxNetworkRetries: 0,
            })
          : null,
    },
    {
      provide: PAYMENT_GATEWAY,
      inject: [paymentsConfig.KEY, SIMULATED_GATEWAY_STORE, STRIPE_CLIENT],
      useFactory: (
        config: ConfigType<typeof paymentsConfig>,
        simulatedStore: SimulatedGatewayStore,
        stripeClient: Stripe | null,
      ) => {
        if (config.provider === 'simulated') {
          return new SimulatedPaymentGateway(simulatedStore);
        }
        if (
          config.provider === 'stripe_test' &&
          stripeClient &&
          config.stripeAccountId &&
          config.stripeWebhookSecret
        ) {
          return new StripePaymentGateway(
            stripeClient,
            config.stripeWebhookSecret,
            config.stripeAccountId,
          );
        }
        return new DisabledPaymentGateway();
      },
    },
    PaymentsRepository,
    PaymentOperationsService,
    PaymentRefundsService,
    PaymentsService,
    PaymentReconciliationService,
  ],
  exports: [
    SIMULATED_GATEWAY_STORE,
    PAYMENT_GATEWAY,
    PaymentsRepository,
    PaymentOperationsService,
    PaymentRefundsService,
    PaymentsService,
    PaymentReconciliationService,
  ],
})
export class PaymentsCoreModule {}

@Module({
  imports: [PaymentsCoreModule],
  controllers: [
    CustomerPaymentsController,
    AdminPaymentsController,
    StripeWebhookController,
  ],
  exports: [PaymentsCoreModule],
})
export class PaymentsModule {}

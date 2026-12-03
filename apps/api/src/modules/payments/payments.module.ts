import { Module } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';
import Stripe from 'stripe';
import { paymentsConfig } from '../../config/index.js';
import { QueueModule } from '../../infrastructure/queue/queue.module.js';
import { CheckoutCoreModule } from '../checkout/checkout.module.js';
import { MessagingModule } from '../messaging/messaging.module.js';
import { OrdersCoreModule } from '../orders/orders.module.js';
import {
  CircuitBreakerPaymentGateway,
  PAYMENT_CIRCUIT_BREAKER,
  PaymentCircuitBreaker,
} from './gateways/payment-circuit-breaker.js';
import {
  DisabledPaymentGateway,
  PAYMENT_GATEWAY,
  SIMULATED_GATEWAY_STORE,
  type PaymentGateway,
} from './gateways/payment-gateway.contract.js';
import {
  RemoteSimulatedPaymentGateway,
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
import { PaymentsFacade } from './payments.facade.js';
import { PaymentsRepository } from './payments.repository.js';
import { PaymentsService } from './payments.service.js';
import { StripeWebhookController } from './stripe-webhook.controller.js';
import { trackCircuitState } from '../../infrastructure/observability/telemetry.metrics.js';

declare const __ORDERFLOW_PRODUCTION_BUILD__: boolean | undefined;

@Module({
  imports: [OrdersCoreModule, CheckoutCoreModule, MessagingModule, QueueModule],
  providers: [
    {
      provide: SIMULATED_GATEWAY_STORE,
      inject: [paymentsConfig.KEY],
      useFactory: (config: ConfigType<typeof paymentsConfig>) =>
        typeof __ORDERFLOW_PRODUCTION_BUILD__ !== 'undefined' &&
        __ORDERFLOW_PRODUCTION_BUILD__
          ? null
          : new SimulatedGatewayStore(config.simulatedScope),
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
      provide: PAYMENT_CIRCUIT_BREAKER,
      inject: [paymentsConfig.KEY, PinoLogger],
      useFactory: (
        config: ConfigType<typeof paymentsConfig>,
        logger: PinoLogger,
      ) => {
        const circuitMetrics = trackCircuitState(config.provider);
        return new PaymentCircuitBreaker({
          failureThreshold: config.breakerFailureThreshold,
          openMs: config.breakerOpenMs,
          halfOpenMaxProbes: config.breakerHalfOpenMaxProbes,
          onTransition: (from, to, reason) => {
            // Metrics observe transitions; the state machine is untouched.
            circuitMetrics.onTransition(config.provider, from, to);
            logger.warn({
              event: 'payment_circuit_breaker_transition',
              provider: config.provider,
              from,
              to,
              reason,
            });
          },
        });
      },
    },
    {
      provide: PAYMENT_GATEWAY,
      inject: [
        paymentsConfig.KEY,
        SIMULATED_GATEWAY_STORE,
        STRIPE_CLIENT,
        PAYMENT_CIRCUIT_BREAKER,
        PinoLogger,
      ],
      useFactory: (
        config: ConfigType<typeof paymentsConfig>,
        simulatedStore: SimulatedGatewayStore | null,
        stripeClient: Stripe | null,
        breaker: PaymentCircuitBreaker,
        logger: PinoLogger,
      ) => {
        let inner: PaymentGateway | null = null;
        if (
          !(
            typeof __ORDERFLOW_PRODUCTION_BUILD__ !== 'undefined' &&
            __ORDERFLOW_PRODUCTION_BUILD__
          ) &&
          config.provider === 'simulated' &&
          simulatedStore
        ) {
          if (!config.simulatedUrl && config.nodeEnv !== 'test') {
            throw new Error(
              'PAYMENTS_SIMULATED_URL is required when PAYMENTS_PROVIDER=simulated outside isolated test mode.',
            );
          }
          inner = config.simulatedUrl
            ? new RemoteSimulatedPaymentGateway(
                config.simulatedUrl,
                config.simulatedScope,
              )
            : new SimulatedPaymentGateway(simulatedStore);
        } else if (
          config.provider === 'stripe_test' &&
          stripeClient &&
          config.stripeAccountId &&
          config.stripeWebhookSecret
        ) {
          inner = new StripePaymentGateway(
            stripeClient,
            config.stripeWebhookSecret,
            config.stripeAccountId,
          );
        }

        if (!inner) {
          return new DisabledPaymentGateway();
        }
        return new CircuitBreakerPaymentGateway(inner, breaker, logger);
      },
    },
    PaymentsRepository,
    PaymentOperationsService,
    PaymentRefundsService,
    PaymentsService,
    PaymentReconciliationService,
    PaymentsFacade,
  ],
  exports: [
    SIMULATED_GATEWAY_STORE,
    PAYMENT_CIRCUIT_BREAKER,
    PAYMENT_GATEWAY,
    PaymentsRepository,
    PaymentOperationsService,
    PaymentRefundsService,
    PaymentsService,
    PaymentReconciliationService,
    PaymentsFacade,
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

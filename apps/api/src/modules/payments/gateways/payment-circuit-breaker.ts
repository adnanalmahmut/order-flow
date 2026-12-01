import { PinoLogger } from 'nestjs-pino';
import {
  type CancelPaymentIntentInput,
  type CreateCompensatingRefundInput,
  type CreatePaymentIntentInput,
  type GatewayPaymentObservation,
  type GatewayRefundObservation,
  type PaymentGateway,
  PaymentGatewayError,
  type RetrievePaymentIntentInput,
  type RetrieveRefundInput,
  type VerifiedWebhookEvent,
} from './payment-gateway.contract.js';

export const PAYMENT_CIRCUIT_BREAKER = Symbol('PAYMENT_CIRCUIT_BREAKER');

export type CircuitBreakerState = 'closed' | 'open' | 'half_open';

export interface PaymentCircuitBreakerOptions {
  failureThreshold: number;
  openMs: number;
  halfOpenMaxProbes: number;
  now?: () => number;
  onTransition?: (
    from: CircuitBreakerState,
    to: CircuitBreakerState,
    reason: string,
  ) => void;
}

export function isCircuitBreakerTransientFailure(error: unknown): boolean {
  if (error instanceof PaymentGatewayError) {
    return error.retryable && error.code !== 'PROVIDER_CIRCUIT_OPEN';
  }
  return true;
}

export class PaymentCircuitBreaker {
  private state: CircuitBreakerState = 'closed';
  private consecutiveFailures = 0;
  private openedAtMs: number | null = null;
  private halfOpenInFlight = 0;
  private readonly now: () => number;

  constructor(private readonly options: PaymentCircuitBreakerOptions) {
    this.now = options.now ?? (() => Date.now());
  }

  getState(): CircuitBreakerState {
    this.refreshState();
    return this.state;
  }

  getOpenDelayMs(): number | null {
    this.refreshState();
    if (this.state === 'open') {
      const elapsed = this.now() - (this.openedAtMs ?? 0);
      return Math.max(1, this.options.openMs - elapsed);
    }
    if (
      this.state === 'half_open' &&
      this.halfOpenInFlight >= this.options.halfOpenMaxProbes
    ) {
      return Math.max(1, Math.min(this.options.openMs, 1_000));
    }
    return null;
  }

  async execute<T>(work: () => Promise<T>): Promise<T> {
    const openDelay = this.getOpenDelayMs();
    if (openDelay !== null) {
      throw new PaymentGatewayError('PROVIDER_CIRCUIT_OPEN', true, false);
    }

    const isHalfOpenProbe = this.state === 'half_open';
    if (isHalfOpenProbe) {
      this.halfOpenInFlight += 1;
    }

    try {
      const result = await work();
      if (isHalfOpenProbe) {
        this.halfOpenInFlight = Math.max(0, this.halfOpenInFlight - 1);
      }
      this.onHealthyResponse('provider_call_succeeded');
      return result;
    } catch (error) {
      if (isHalfOpenProbe) {
        this.halfOpenInFlight = Math.max(0, this.halfOpenInFlight - 1);
      }
      if (isCircuitBreakerTransientFailure(error)) {
        const reason =
          error instanceof PaymentGatewayError
            ? error.code
            : 'unexpected_provider_error';
        this.onTransientFailure(reason);
      } else {
        this.onHealthyResponse('provider_business_response');
      }
      throw error;
    }
  }

  reset(): void {
    const previous = this.state;
    this.state = 'closed';
    this.consecutiveFailures = 0;
    this.openedAtMs = null;
    this.halfOpenInFlight = 0;
    if (previous !== 'closed') {
      this.options.onTransition?.(previous, 'closed', 'manual_reset');
    }
  }

  private refreshState(): void {
    if (this.state !== 'open' || this.openedAtMs === null) {
      return;
    }
    if (this.now() - this.openedAtMs >= this.options.openMs) {
      this.transition('half_open', 'open_cooldown_elapsed');
    }
  }

  private onHealthyResponse(reason: string): void {
    this.consecutiveFailures = 0;
    this.openedAtMs = null;
    if (this.state !== 'closed') {
      this.transition('closed', reason);
    }
  }

  private onTransientFailure(reason: string): void {
    if (this.state === 'half_open') {
      this.openedAtMs = this.now();
      this.consecutiveFailures = this.options.failureThreshold;
      this.transition('open', reason);
      return;
    }

    this.consecutiveFailures += 1;
    if (
      this.state === 'closed' &&
      this.consecutiveFailures >= this.options.failureThreshold
    ) {
      this.openedAtMs = this.now();
      this.transition('open', reason);
    }
  }

  private transition(to: CircuitBreakerState, reason: string): void {
    const from = this.state;
    if (from === to) return;
    this.state = to;
    if (to !== 'half_open') {
      this.halfOpenInFlight = 0;
    }
    this.options.onTransition?.(from, to, reason);
  }
}

export class CircuitBreakerPaymentGateway implements PaymentGateway {
  readonly verifyWebhook?: (
    rawBody: Buffer,
    signatureHeader: string,
  ) => VerifiedWebhookEvent;

  constructor(
    private readonly inner: PaymentGateway,
    private readonly breaker: PaymentCircuitBreaker,
    private readonly logger?: PinoLogger,
  ) {
    if (inner.verifyWebhook) {
      const verifyFn = inner.verifyWebhook.bind(inner);
      this.verifyWebhook = (rawBody, signatureHeader) =>
        verifyFn(rawBody, signatureHeader);
    }
  }

  get provider() {
    return this.inner.provider;
  }

  get providerScope() {
    return this.inner.providerScope;
  }

  get maxAmountMinor() {
    return this.inner.maxAmountMinor;
  }

  getCircuitOpenDelayMs(): number | null {
    const delay = this.breaker.getOpenDelayMs();
    if (delay !== null && this.logger) {
      this.logger.debug({
        event: 'payment_circuit_breaker_deferred',
        provider: this.provider,
        delayMs: delay,
      });
    }
    return delay;
  }

  createPaymentIntent(
    input: CreatePaymentIntentInput,
  ): Promise<GatewayPaymentObservation> {
    return this.breaker.execute(() => this.inner.createPaymentIntent(input));
  }

  retrievePaymentIntent(
    input: RetrievePaymentIntentInput,
  ): Promise<GatewayPaymentObservation> {
    return this.breaker.execute(() => this.inner.retrievePaymentIntent(input));
  }

  cancelPaymentIntent(
    input: CancelPaymentIntentInput,
  ): Promise<GatewayPaymentObservation> {
    return this.breaker.execute(() => this.inner.cancelPaymentIntent(input));
  }

  createCompensatingRefund(
    input: CreateCompensatingRefundInput,
  ): Promise<GatewayRefundObservation> {
    return this.breaker.execute(() =>
      this.inner.createCompensatingRefund(input),
    );
  }

  retrieveRefund(
    input: RetrieveRefundInput,
  ): Promise<GatewayRefundObservation> {
    return this.breaker.execute(() => this.inner.retrieveRefund(input));
  }
}

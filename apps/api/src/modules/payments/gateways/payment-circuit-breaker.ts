import { AsyncLocalStorage } from 'node:async_hooks';
import { PinoLogger } from 'nestjs-pino';
import {
  type CancelPaymentIntentInput,
  type CreateCompensatingRefundInput,
  type CreatePaymentIntentInput,
  type GatewayCircuitAdmission,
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

export type CircuitBreakerAdmission =
  | {
      admitted: true;
      run<T>(work: () => Promise<T>): Promise<T>;
      cancel(): void;
    }
  | {
      admitted: false;
      openDelayMs: number;
    };

export class PaymentCircuitBreaker {
  private state: CircuitBreakerState = 'closed';
  private consecutiveFailures = 0;
  private openedAtMs: number | null = null;
  private halfOpenInFlight = 0;
  private epoch = 0;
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

  acquireAdmission(): CircuitBreakerAdmission {
    const openDelay = this.getOpenDelayMs();
    if (openDelay !== null) {
      return { admitted: false, openDelayMs: openDelay };
    }

    const capturedEpoch = this.epoch;
    const isHalfOpenProbe = this.state === 'half_open';
    if (isHalfOpenProbe) {
      this.halfOpenInFlight += 1;
    }

    let settled = false;

    const releaseHalfOpenIfCurrent = () => {
      if (isHalfOpenProbe && this.epoch === capturedEpoch) {
        this.halfOpenInFlight = Math.max(0, this.halfOpenInFlight - 1);
      }
    };

    return {
      admitted: true,
      cancel: () => {
        if (settled) return;
        settled = true;
        releaseHalfOpenIfCurrent();
      },
      run: async <T>(work: () => Promise<T>): Promise<T> => {
        try {
          const result = await work();
          if (!settled) {
            settled = true;
            if (this.epoch === capturedEpoch) {
              releaseHalfOpenIfCurrent();
              this.onHealthyResponse('provider_call_succeeded');
            }
          }
          return result;
        } catch (error) {
          if (!settled) {
            settled = true;
            if (this.epoch === capturedEpoch) {
              releaseHalfOpenIfCurrent();
              if (isCircuitBreakerTransientFailure(error)) {
                const reason =
                  error instanceof PaymentGatewayError
                    ? error.code
                    : 'unexpected_provider_error';
                this.onTransientFailure(reason);
              } else {
                this.onHealthyResponse('provider_business_response');
              }
            }
          }
          throw error;
        }
      },
    };
  }

  async execute<T>(work: () => Promise<T>): Promise<T> {
    const decision = this.acquireAdmission();
    if (!decision.admitted) {
      throw new PaymentGatewayError('PROVIDER_CIRCUIT_OPEN', true, false);
    }
    return decision.run(work);
  }

  reset(): void {
    const previous = this.state;
    this.state = 'closed';
    this.consecutiveFailures = 0;
    this.openedAtMs = null;
    this.halfOpenInFlight = 0;
    this.epoch += 1;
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
    this.epoch += 1;
    this.halfOpenInFlight = 0;
    this.options.onTransition?.(from, to, reason);
  }
}

export class CircuitBreakerPaymentGateway implements PaymentGateway {
  private readonly admittedContext = new AsyncLocalStorage<boolean>();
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

  acquireCircuitAdmission(): GatewayCircuitAdmission {
    const decision = this.breaker.acquireAdmission();
    if (!decision.admitted) {
      if (this.logger) {
        this.logger.debug({
          event: 'payment_circuit_breaker_deferred',
          provider: this.provider,
          delayMs: decision.openDelayMs,
        });
      }
      return decision;
    }
    return {
      admitted: true,
      cancel: () => decision.cancel(),
      execute: (work) =>
        decision.run(() => this.admittedContext.run(true, () => work(this))),
    };
  }

  createPaymentIntent(
    input: CreatePaymentIntentInput,
  ): Promise<GatewayPaymentObservation> {
    if (this.admittedContext.getStore()) {
      return this.inner.createPaymentIntent(input);
    }
    return this.breaker.execute(() => this.inner.createPaymentIntent(input));
  }

  retrievePaymentIntent(
    input: RetrievePaymentIntentInput,
  ): Promise<GatewayPaymentObservation> {
    if (this.admittedContext.getStore()) {
      return this.inner.retrievePaymentIntent(input);
    }
    return this.breaker.execute(() => this.inner.retrievePaymentIntent(input));
  }

  cancelPaymentIntent(
    input: CancelPaymentIntentInput,
  ): Promise<GatewayPaymentObservation> {
    if (this.admittedContext.getStore()) {
      return this.inner.cancelPaymentIntent(input);
    }
    return this.breaker.execute(() => this.inner.cancelPaymentIntent(input));
  }

  createCompensatingRefund(
    input: CreateCompensatingRefundInput,
  ): Promise<GatewayRefundObservation> {
    if (this.admittedContext.getStore()) {
      return this.inner.createCompensatingRefund(input);
    }
    return this.breaker.execute(() =>
      this.inner.createCompensatingRefund(input),
    );
  }

  retrieveRefund(
    input: RetrieveRefundInput,
  ): Promise<GatewayRefundObservation> {
    if (this.admittedContext.getStore()) {
      return this.inner.retrieveRefund(input);
    }
    return this.breaker.execute(() => this.inner.retrieveRefund(input));
  }
}

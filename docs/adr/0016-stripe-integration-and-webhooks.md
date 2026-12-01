# ADR 0016: Stripe Test Mode Integration and Verified Webhooks

## Context

OrderFlow must integrate real external PaymentIntent and refund flows in Stripe Test Mode behind the provider-neutral `PaymentGateway` port while rejecting live-mode credentials, preserving raw request bytes for webhook HMAC verification, and reusing existing orchestration and compensating refund logic.

## Decision

1. **Test-Mode-Only SDK Boundary & Verified Account Identity:** All `stripe` SDK usage is confined to `apps/api/src/modules/payments/gateways/stripe.gateway.ts` with a pinned SDK version (`23.2.0`) and API version (`2026-11-18.endive`). `paymentsConfig` fails startup if live credentials (`sk_live_`, `rk_live_`) are configured in any environment or if `stripe_test` is selected without valid test keys (`sk_test_`/`rk_test_`, `whsec_`, and `STRIPE_ACCOUNT_ID` `acct_...`). `StripePaymentGateway` scopes records to `stripe_test:<accountId>`, attests the active credential via `accounts.retrieve(null)` and `balance.retrieve()` (`livemode === false`) before financial mutations or retrievals, and rejects account or mode mismatches without mutating provider state.
2. **Raw Body Preservation & Webhook Security:** `AuthenticationInfrastructureModule` enables `rawBody: true` on the non-auth JSON parser while keeping the bounded request body limit and preserving Better Auth's raw stream on `/api/auth`. `POST /api/webhooks/stripe` runs as a version-neutral `@AllowAnonymous()` and `@SkipThrottle()` route excluded narrowly from origin CSRF checks, authenticating callers exclusively with `stripe.webhooks.constructEvent(rawBody, stripe-signature, webhookSecret)` against untouched raw bytes.
3. **Durable Receipt & Review Classification:** Validated webhooks persist a deduplicated row in `payment_provider_events` (including `charge_id_for_refund_lookup`, `charge_refund_id`, `charge_refund_amount_minor`, and `charge_refund_currency` for `charge.refunded`) inside PostgreSQL before returning `200 { received: true }`. State transitions still fetch authoritative PaymentIntent or Refund objects from Stripe outside database transactions so delayed or out-of-order deliveries converge deterministically. Disputes (`charge.dispute.*`) and `charge.refunded` events not verified against a matching local compensating refund transition to `review_required`.

## Consequences

Stripe Test Mode executes the same transactional confirmation and compensating refund invariants established with the simulated gateway, with zero leakage of Stripe SDK types, client secrets, or raw webhook payloads into business modules or logs.

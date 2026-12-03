# Transactional email and Stripe sandbox

## Resend

Add a dedicated sending subdomain in Resend. Publish the SPF and DKIM
records Resend supplies, including the sending DNS records for the selected
region. Wait for domain verification in the provider dashboard before
setting `MAIL_FROM` to an address on that domain. Create a sending-only API
key scoped to the verified domain and put it in the
[`resend_api_key` secret file](secrets.md). [Resend domain verification](https://resend.com/docs/dashboard/domains/introduction) · [Resend domain-scoped keys](https://resend.com/docs/knowledge-base/setting-up-resend-for-multi-tenants)

From the intended environment, register a test user, confirm that email
verification returns to the configured HTTPS host, then sign in. Request
a password reset and verify that the old password stops working and the
new password works. Verify failure alerts using a test recipient and avoid
recording the verification or reset link in operational logs.

Repository CI verifies those flows with the real transport and a test-only
fetch stub on an isolated network. Provider DNS, sender verification,
credential installation and real delivery require external configuration.

## Stripe sandbox

Leave `PAYMENTS_PROVIDER=disabled` for the initial public deployment.
Use a separate staging deployment for Stripe sandbox verification. Set
`PAYMENTS_PROVIDER=stripe_test` and its expected `STRIPE_ACCOUNT_ID`, then
include `infra/production/compose.stripe-test.yaml` after the base Compose
file. Mount the sandbox API key and signing secret as described in the
[secret guide](secrets.md). The gateway checks the Stripe account ID and
that the authenticated balance reports `livemode=false` before processing.
Keep live keys out of every environment.

Create a sandbox HTTPS event destination at `/api/webhooks/stripe` for
the staging hostname. Subscribe to the PaymentIntent, refund and dispute
events listed in the [Stripe gateway](../../apps/api/src/modules/payments/gateways/stripe.gateway.ts).
Use the destination's signing secret and keep the body unmodified through the
proxy. Test keys, accounts and signing secrets are specific to the environment.
[Stripe webhooks](https://docs.stripe.com/webhooks) · [Stripe test payment methods](https://docs.stripe.com/testing)

1. Create an OrderFlow checkout in staging and initiate its PaymentIntent
   from the API. Complete it with a documented sandbox payment method.
2. Verify signed webhook receipt, settled checkout state and exactly-once
   inventory consumption. Resend the sandbox event and confirm that it
   creates no additional inventory or payment movement.
3. Use a short-lived checkout to exercise a late sandbox capture. Coordinate
   event delivery so the checkout expires before the capture is applied.
   Verify a single full compensation refund and repeat the event to check
   idempotency.

The repository tests cover sandbox credential and account checks, signed
webhook handling, duplicates and compensation. Real sandbox execution
requires authorized test credentials, a staged HTTPS endpoint and a
configured signing secret.

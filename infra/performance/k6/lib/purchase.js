import { check, sleep } from 'k6';
import { apiRequest, safeJson, simulatorControlRequest } from './http.js';
import { recordCheckoutSuccess, recordWorkflowOutcome } from './metrics.js';
import { createIdempotencyKey } from './selection.js';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

export function eligibleQuote(body) {
  return (
    body?.eligible === true && /^qt_v1_[a-f0-9]{64}$/.test(body.quoteToken)
  );
}

export function validCheckout(body, status = 'pending_payment') {
  return (
    uuid.test(body?.id) &&
    body.status === status &&
    body.currency === 'USD' &&
    Number.isSafeInteger(body.totalAmountMinor) &&
    body.totalAmountMinor > 0 &&
    Array.isArray(body.storeOrders) &&
    body.storeOrders.length > 0
  );
}

function readCheckout(config, cookie, checkout, status) {
  const res = apiRequest(config, 'GET', '/api/v1/checkouts/' + checkout.id, {
    route: 'GET /api/v1/checkouts/:checkoutId',
    cookie,
  });
  const body = safeJson(res);
  return (
    res.status === 200 &&
    validCheckout(body, status) &&
    body.id === checkout.id &&
    body.totalAmountMinor === checkout.totalAmountMinor
  );
}

function createCheckout(config, cookie, products, workflow) {
  for (const product of products) {
    const res = apiRequest(config, 'PUT', '/api/v1/cart/items/' + product.id, {
      route: 'PUT /api/v1/cart/items/:productId',
      cookie,
      body: { quantity: 1 },
    });
    const stores = safeJson(res)?.stores;
    if (
      !check(res, {
        'cart contains requested item': (r) =>
          r.status === 200 &&
          Array.isArray(stores) &&
          stores.some(
            (store) =>
              Array.isArray(store.items) &&
              store.items.some(
                (item) => item.productId === product.id && item.quantity === 1,
              ),
          ),
      })
    )
      return null;
  }
  const quoteRes = apiRequest(config, 'POST', '/api/v1/checkout/quote', {
    cookie,
    body: {},
  });
  const quote = safeJson(quoteRes);
  if (
    !check(quoteRes, {
      'eligible quote with expected stores': (r) =>
        r.status === 200 &&
        eligibleQuote(quote) &&
        Array.isArray(quote.stores) &&
        quote.stores.length === products.length &&
        products.every((p) =>
          quote.stores.some((s) => s.storeId === p.storeId),
        ),
    })
  )
    return null;

  const start = Date.now();
  const res = apiRequest(config, 'POST', '/api/v1/checkouts', {
    cookie,
    idempotencyKey: createIdempotencyKey(),
    body: { quoteToken: quote.quoteToken },
    expectedStatuses: [201],
  });
  const checkout = safeJson(res);
  if (
    !check(res, {
      'pending checkout matches quote': (r) =>
        r.status === 201 &&
        validCheckout(checkout) &&
        checkout.totalAmountMinor === quote.totalAmountMinor &&
        checkout.storeOrders.length === products.length &&
        products.every((p) =>
          checkout.storeOrders.some((s) => s.storeId === p.storeId),
        ),
    })
  )
    return null;
  recordCheckoutSuccess(workflow, Date.now() - start);
  return checkout;
}

function confirmPayment(config, cookie, checkout) {
  const path = '/api/v1/checkouts/' + checkout.id + '/payment';
  const res = apiRequest(config, 'POST', path, {
    route: 'POST /api/v1/checkouts/:checkoutId/payment',
    cookie,
    body: {},
    expectedStatuses: [200, 202],
  });
  const session = safeJson(res);
  const paymentId = session?.payment?.id;
  if (
    !check(res, {
      'payment initiation returned a valid session': (r) =>
        uuid.test(paymentId) &&
        ((r.status === 202 && session.outcome === 'pending_reconciliation') ||
          (r.status === 200 &&
            ['ready', 'existing'].includes(session.outcome))),
    })
  )
    return false;

  let payment = session.payment;
  let captureSent = false;
  const attempts = Number(__ENV.PERF_CONFIRM_POLL_ATTEMPTS || 40);
  if (!Number.isSafeInteger(attempts) || attempts < 1)
    throw new Error('Invalid confirmation poll limit');
  const deadline = Date.now() + attempts * 500;
  for (let i = 0; i <= attempts; i++) {
    if (
      !payment ||
      payment.id !== paymentId ||
      payment.checkoutId !== checkout.id ||
      payment.provider !== 'simulated' ||
      payment.currency !== checkout.currency ||
      payment.expectedAmountMinor !== checkout.totalAmountMinor
    )
      return false;

    if (payment.applicationStatus === 'applied') {
      return (
        payment.collectionStatus === 'captured' &&
        payment.capturedAmountMinor === checkout.totalAmountMinor &&
        readCheckout(config, cookie, checkout, 'confirmed')
      );
    }
    if (
      payment.applicationStatus !== 'pending' ||
      !['provisioning', 'awaiting_payment', 'processing', 'captured'].includes(
        payment.collectionStatus,
      )
    )
      return false;
    if (i === attempts || Date.now() >= deadline) return false;

    // A pending initiation may still be creating the intent. Only capture a collectible payment once.
    if (payment.collectionStatus === 'captured') captureSent = true;
    if (
      payment.collectionStatus === 'awaiting_payment' &&
      !captureSent &&
      (i > 0 || res.status === 200)
    ) {
      const capture = simulatorControlRequest(
        config,
        'POST',
        '/control/intents/capture-by-correlation',
        { paymentId },
      );
      const body = safeJson(capture);
      if (
        !check(capture, {
          'simulator captured the expected payment': (r) =>
            r.status === 200 &&
            body?.collectionStatus === 'captured' &&
            body.correlationPaymentId === paymentId &&
            body.correlationCheckoutId === checkout.id &&
            body.capturedAmountMinor === checkout.totalAmountMinor,
        })
      )
        return false;
      captureSent = true;
    }
    sleep(0.5);
    const read = apiRequest(config, 'GET', path, {
      route: 'GET /api/v1/checkouts/:checkoutId/payment',
      cookie,
    });
    if (read.status !== 200) return false;
    payment = safeJson(read);
  }
  return false;
}

export function runPurchase(
  config,
  customer,
  products,
  workflow,
  { pay = false, readBack = false, stores = 1 } = {},
) {
  const start = Date.now();
  let outcome = 'error';
  try {
    if (products.length !== stores) return false;
    const checkout = createCheckout(
      config,
      customer.cookie,
      products,
      workflow,
    );
    if (!checkout) return false;
    if (
      readBack &&
      !readCheckout(config, customer.cookie, checkout, 'pending_payment')
    )
      return false;
    if (pay && !confirmPayment(config, customer.cookie, checkout)) return false;
    outcome = pay ? 'confirmed' : 'created';
    return true;
  } finally {
    check(outcome, {
      'purchase reached required state': (result) => result !== 'error',
    });
    recordWorkflowOutcome(workflow, outcome, Date.now() - start);
  }
}

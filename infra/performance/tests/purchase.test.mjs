import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

const mocks = {
  k6: 'export const sleep=()=>{}, check=(v,rules)=>globalThis.checkResponse(v,rules)',
  'k6/execution': "export default { scenario: {name:'measure'} }",
  'k6/metrics':
    'export const Counter=class {constructor(name){this.name=name} add(n){globalThis.record(this.name,n)}}, Trend=Counter',
  'k6/http':
    'export default { request:(...args)=>globalThis.respond(...args) }',
  'k6/crypto': 'export const randomBytes=n=>new Uint8Array(n)',
  'k6/data':
    'export const SharedArray=class { constructor(name,init){return init()} }',
};
const hook = registerHooks({
  resolve(specifier, context, next) {
    return Object.hasOwn(mocks, specifier)
      ? {
          shortCircuit: true,
          url: 'data:text/javascript,' + encodeURIComponent(mocks[specifier]),
        }
      : next(specifier, context);
  },
});
const id = '10000000-0000-4000-8000-000000000001';
const paymentId = '20000000-0000-4000-8000-000000000002';
const manifest = { products: [{ id, storeId: id }], customers: [{}] };
Object.assign(globalThis, {
  __ENV: { ORDERFLOW_PERF_ENV: 'isolated', PERF_CONFIRM_POLL_ATTEMPTS: '5' },
  __VU: 1,
  __ITER: 0,
  open: () => JSON.stringify(manifest),
});
const { runFullPurchase } = await import('../k6/scenarios/full-purchase.js');
const { runSingleStoreCheckout } =
  await import('../k6/scenarios/single-store-checkout.js');
const { executeMixedCommerceIteration } =
  await import('../k6/lib/mixed-workflow.js');
const { createVuPrng } = await import('../k6/lib/selection.js');
hook.deregister();

const quote = {
  eligible: true,
  quoteToken: 'qt_v1_' + 'a'.repeat(64),
  stores: [{ storeId: id }],
  totalAmountMinor: 200,
};
const checkout = {
  id,
  status: 'pending_payment',
  totalAmountMinor: 200,
  currency: 'USD',
  storeOrders: [{ storeId: id }],
};
const payment = {
  id: paymentId,
  checkoutId: id,
  provider: 'simulated',
  expectedAmountMinor: 200,
  currency: 'USD',
  collectionStatus: 'awaiting_payment',
  applicationStatus: 'pending',
};
const applied = {
  ...payment,
  collectionStatus: 'captured',
  applicationStatus: 'applied',
  capturedAmountMinor: 200,
};
const confirmed = { ...checkout, status: 'confirmed' };
const pending = [
  202,
  {
    outcome: 'pending_reconciliation',
    payment: { ...payment, collectionStatus: 'provisioning' },
  },
];
const session = [200, { outcome: 'ready', payment }];
const data = { customerSessions: [{}], merchantSessions: [{}] };
function run(overrides = {}, workflow = runFullPurchase) {
  const counts = {},
    failed = [];
  let captures = 0,
    reads = 0;
  globalThis.record = (name, n) => {
    counts[name] = (counts[name] ?? 0) + n;
  };
  globalThis.checkResponse = (value, rules) => {
    const errors = Object.keys(rules).filter((key) => !rules[key](value));
    failed.push(...errors);
    return !errors.length;
  };
  globalThis.respond = (method, url) => {
    let response;
    if (method === 'PUT')
      response = [
        200,
        { id, stores: [{ items: [{ productId: id, quantity: 1 }] }] },
      ];
    else if (url.endsWith('/quote')) response = [200, overrides.quote ?? quote];
    else if (url.endsWith('/checkouts'))
      response = [201, overrides.checkout ?? checkout];
    else if (url.endsWith('/payment'))
      response =
        method === 'POST'
          ? (overrides.session ?? session)
          : [200, overrides.read?.(reads++) ?? applied];
    else if (url.includes('/capture-by-correlation')) {
      captures++;
      response = [
        200,
        {
          collectionStatus: 'captured',
          correlationPaymentId: paymentId,
          correlationCheckoutId: id,
          capturedAmountMinor: 200,
        },
      ];
    } else response = [200, overrides.final ?? confirmed];
    return {
      status: response[0],
      body: 'json',
      json: () => response[1],
      timings: { duration: 1 },
    };
  };
  workflow(data);
  return { counts, failed, captures };
}
for (const [name, overrides] of Object.entries({
  'missing quote token': { quote: {} },
  'missing checkout id': { checkout: { ...checkout, id: null } },
  'invalid checkout state': { checkout: confirmed },
  'missing payment id': {
    session: [200, { outcome: 'ready', payment: { ...payment, id: null } }],
  },
  'wrong payment checkout': {
    session: [
      200,
      { outcome: 'ready', payment: { ...payment, checkoutId: paymentId } },
    ],
  },
  'pending timeout': { session: pending, read: () => pending[1].payment },
  'cancelled payment': {
    session: pending,
    read: () => ({ ...payment, collectionStatus: 'cancelled' }),
  },
  'rejected capture': {
    read: () => ({ ...applied, applicationStatus: 'rejected' }),
  },
  'unconfirmed checkout': { final: checkout },
  'another checkout': { final: { ...confirmed, id: paymentId } },
})) {
  test('full purchase rejects ' + name, () => {
    const { failed, counts } = run(overrides);
    assert.ok(failed.length > 0);
    assert.equal(counts.orderflow_workflow_iterations_total, 1);
    assert.equal(counts.orderflow_workflow_failures_total, 1);
    assert.equal(counts.orderflow_confirmed_purchases_total ?? 0, 0);
  });
}
for (const [name, overrides, expected] of [
  ['ready', {}, 1],
  [
    'pending then ready',
    { session: pending, read: (i) => (i === 0 ? payment : applied) },
    1,
  ],
  ['already captured', { session: pending }, 0],
]) {
  test('confirms once for ' + name, () => {
    const { counts, failed, captures } = run(overrides);
    assert.deepEqual(failed, []);
    assert.equal(captures, expected);
    assert.equal(counts.orderflow_checkout_success_total, 1);
    assert.equal(counts.orderflow_confirmed_purchases_total, 1);
  });
}
test('single-store and mixed checkout reject 201 without an id', () => {
  let seed = 1;
  while (createVuPrng(seed).nextUint32() % 100 !== 90) seed++;
  for (const workflow of [
    runSingleStoreCheckout,
    () => executeMixedCommerceIteration({ seed }, manifest, data),
  ]) {
    const result = run({ checkout: { ...checkout, id: undefined } }, workflow);
    assert.ok(result.failed.length);
    assert.equal(result.counts.orderflow_workflow_failures_total, 1);
    assert.equal(result.counts.orderflow_checkout_success_total ?? 0, 0);
  }
});

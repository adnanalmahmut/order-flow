function cookieFromRes(res) {
  const list = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  return list
    .map((c) => c.split(';')[0].trim())
    .filter(Boolean)
    .join('; ');
}

export async function apiJson(baseUrl, origin, method, path, opts = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      Accept: 'application/json',
      Origin: origin,
      ...(opts.cookie ? { Cookie: opts.cookie } : {}),
      ...(opts.idempotencyKey
        ? { 'Idempotency-Key': opts.idempotencyKey }
        : {}),
      ...(opts.body !== undefined
        ? { 'Content-Type': 'application/json' }
        : {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  return {
    status: res.status,
    body: text ? JSON.parse(text) : null,
    cookie: cookieFromRes(res),
  };
}

export async function capturePayment(env, checkoutId, cookie) {
  const path = '/api/v1/checkouts/' + checkoutId + '/payment';
  const start = await apiJson(
    env.PERF_BASE_URL,
    env.PERF_BASE_URL,
    'POST',
    path,
    { cookie, body: {} },
  );
  const paymentId = start.body?.payment?.id;
  if (![200, 202].includes(start.status) || !paymentId)
    throw new Error('Invalid payment initiation');
  let payment = start.body.payment;
  for (let i = 0; i < 40; i++) {
    if (
      payment?.id !== paymentId ||
      payment.checkoutId !== checkoutId ||
      payment.provider !== 'simulated' ||
      payment.applicationStatus === 'rejected' ||
      payment.collectionStatus === 'cancelled'
    )
      throw new Error('Payment not collectible');
    if (payment.collectionStatus === 'captured') return paymentId;
    if (
      payment.collectionStatus === 'awaiting_payment' &&
      (i > 0 || start.status === 200)
    ) {
      const res = await fetch(
        new URL(
          '/control/intents/capture-by-correlation',
          env.PERF_SIMULATOR_URL,
        ),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', connection: 'close' },
          body: JSON.stringify({ paymentId }),
        },
      );
      const observation = await res.json();
      if (
        !res.ok ||
        observation.collectionStatus !== 'captured' ||
        observation.correlationPaymentId !== paymentId ||
        observation.correlationCheckoutId !== checkoutId ||
        observation.capturedAmountMinor !== payment.expectedAmountMinor
      )
        throw new Error('Simulator capture did not match payment');
      return paymentId;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    const read = await apiJson(
      env.PERF_BASE_URL,
      env.PERF_BASE_URL,
      'GET',
      path,
      { cookie },
    );
    if (read.status !== 200) throw new Error('Payment read failed');
    payment = read.body;
  }
  throw new Error('Payment did not become collectible');
}

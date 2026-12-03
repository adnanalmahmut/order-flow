import http from 'k6/http';
import { apiRequest, extractSessionCookie, safeJson } from './http.js';

const vuSessionCache = new Map();

export function signIn(config, email, password, opts = {}) {
  const res = apiRequest(config, 'POST', '/api/auth/sign-in/email', {
    route: 'POST /api/auth/sign-in/email',
    trafficClass: opts.trafficClass || 'setup',
    phase: opts.phase || 'setup',
    expectedStatuses: [200],
    body: { email, password },
  });

  if (res.status !== 200) {
    throw new Error(`Sign-in failed for ${email}: HTTP ${res.status} ${res.body}`);
  }

  const cookie = extractSessionCookie(res);
  if (!cookie) {
    throw new Error(`Sign-in for ${email} returned no session cookie`);
  }

  const data = safeJson(res);
  return {
    email,
    userId: data && data.user ? data.user.id : null,
    cookie,
  };
}

export function batchSignIn(config, accounts, batchSize = 8) {
  const sessions = [];
  for (let offset = 0; offset < accounts.length; offset += batchSize) {
    const slice = accounts.slice(offset, offset + batchSize);
    const reqs = slice.map((account) => [
      'POST',
      `${config.baseUrl}/api/auth/sign-in/email`,
      JSON.stringify({ email: account.email, password: account.password }),
      {
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Origin: config.trustedOrigin,
        },
        tags: {
          name: 'POST /api/auth/sign-in/email',
          route: 'POST /api/auth/sign-in/email',
          traffic_class: 'setup',
          phase: 'setup',
        },
        timeout: '15s',
      },
    ]);

    const responses = http.batch(reqs);
    for (let i = 0; i < responses.length; i += 1) {
      const res = responses[i];
      const account = slice[i];
      if (res.status !== 200) {
        throw new Error(
          `Batch sign-in failed for ${account.email}: HTTP ${res.status}`,
        );
      }
      const cookie = extractSessionCookie(res);
      if (!cookie) {
        throw new Error(`Batch sign-in for ${account.email} returned no cookie`);
      }
      const data = safeJson(res);
      sessions.push({
        email: account.email,
        userId: (data && data.user ? data.user.id : null) || account.userId,
        organizationId: account.organizationId || null,
        storeId: account.storeId || null,
        cookie,
      });
    }
  }
  return sessions;
}

export function getCachedSession(config, account, opts = {}) {
  const key = account.email;
  if (!opts.forceRefresh && vuSessionCache.has(key)) {
    return vuSessionCache.get(key);
  }
  const session = signIn(config, account.email, account.password, opts);
  vuSessionCache.set(key, session);
  return session;
}

export function getCustomerSession(config, customer, opts = {}) {
  return getCachedSession(config, customer, opts);
}

export function getMerchantSession(config, merchant, opts = {}) {
  return getCachedSession(config, merchant, opts);
}

export function notifySetupComplete() {
  console.log(`__ORDERFLOW_K6_SETUP_DONE__:${Date.now()}`);
}

export function selectCustomerSlice(manifest, count) {
  const customers = Array.isArray(manifest && manifest.customers)
    ? manifest.customers
    : [];
  if (customers.length === 0) return [];
  const reserveTail = customers.length > count ? 1 : 0;
  const usableLength = Math.max(1, customers.length - reserveTail);
  const rawOffset = Number(__ENV.PERF_CUSTOMER_OFFSET || 0);
  const offset = Number.isFinite(rawOffset) && rawOffset >= 0
    ? Math.floor(rawOffset) % usableLength
    : 0;
  const take = Math.min(count, usableLength);
  const selected = [];
  for (let i = 0; i < take; i += 1) {
    selected.push(customers[(offset + i) % usableLength]);
  }
  return selected;
}

export function getAdminSession(config, admin, opts = {}) {
  return getCachedSession(config, admin, opts);
}

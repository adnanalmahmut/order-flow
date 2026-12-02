import { apiRequest, extractSessionCookie, safeJson } from './http.js';

const vuSessionCache = new Map();

export function signIn(config, email, password, opts = {}) {
  const res = apiRequest(config, 'POST', '/api/auth/sign-in/email', {
    route: 'POST /api/auth/sign-in/email',
    trafficClass: opts.trafficClass || 'setup',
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

export function getAdminSession(config, admin, opts = {}) {
  return getCachedSession(config, admin, opts);
}

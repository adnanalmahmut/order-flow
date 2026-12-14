import http from 'k6/http';
import {
  businessConflictsTotal,
  httpDurationMs,
  httpRequestsTotal,
  isWarmupPhase,
  rateLimitedTotal,
  statusFamily,
  unexpectedFailuresTotal,
} from './metrics.js';

export function extractSessionCookie(res) {
  const pairs = [];
  if (res && res.cookies && typeof res.cookies === 'object') {
    for (const name of Object.keys(res.cookies)) {
      const entries = res.cookies[name];
      if (Array.isArray(entries) && entries.length > 0) {
        const latest = entries[entries.length - 1];
        if (latest && latest.value !== undefined) {
          pairs.push(`${name}=${latest.value}`);
        }
      }
    }
  }
  if (pairs.length > 0) {
    return pairs.join('; ');
  }

  const rawHeader =
    res && res.headers
      ? res.headers['Set-Cookie'] || res.headers['set-cookie']
      : null;
  if (!rawHeader) return '';
  const list = Array.isArray(rawHeader) ? rawHeader : [rawHeader];
  return list
    .map((entry) => String(entry).split(';')[0].trim())
    .filter(Boolean)
    .join('; ');
}

export function safeJson(res) {
  if (!res || !res.body) return null;
  try {
    return res.json();
  } catch {
    return null;
  }
}

export function validPage(res) {
  return res.status === 200 && Array.isArray(safeJson(res)?.items);
}

export function validCart(res) {
  const cart = safeJson(res);
  return res.status === 200 && Boolean(cart?.id) && Array.isArray(cart.stores);
}

export function parseProblemCode(res) {
  const body = safeJson(res);
  if (body && typeof body.code === 'string' && body.code.length <= 64) {
    return body.code;
  }
  return 'CONFLICT';
}

export function apiRequest(config, method, path, opts = {}) {
  const route = opts.route || `${method} ${path}`;
  const trafficClass = opts.trafficClass || 'app';
  const expectedStatuses = opts.expectedStatuses || [200];
  const conflictStatuses = opts.conflictStatuses || [];
  const allowRateLimit = opts.allowRateLimit === true;
  const inWarmup = isWarmupPhase();
  const phase = opts.phase || (inWarmup ? 'warmup' : 'measure');

  const headers = {
    Accept: 'application/json',
    Origin: config.trustedOrigin,
  };
  if (opts.cookie) {
    headers.Cookie = opts.cookie;
  }
  if (opts.idempotencyKey) {
    headers['Idempotency-Key'] = opts.idempotencyKey;
  }
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (opts.headers) {
    for (const k of Object.keys(opts.headers)) {
      headers[k] = opts.headers[k];
    }
  }

  const payload =
    opts.body !== undefined ? JSON.stringify(opts.body) : null;

  const tags = {
    name: route,
    route,
    traffic_class: trafficClass,
    phase,
  };

  const res = http.request(method, `${config.baseUrl}${path}`, payload, {
    headers,
    tags,
    timeout: opts.timeout || '15s',
  });

  if (trafficClass === 'app' && !inWarmup) {
    const family = statusFamily(res.status);
    httpRequestsTotal.add(1, { route, status_family: family });
    httpDurationMs.add(res.timings.duration, { route });

    if (res.status === 429) {
      rateLimitedTotal.add(1, { route });
      if (!allowRateLimit) {
        unexpectedFailuresTotal.add(1, {
          route,
          kind: 'rate_limited',
          phase,
          traffic_class: trafficClass,
        });
      }
    } else if (conflictStatuses.indexOf(res.status) !== -1) {
      if (!inWarmup) {
        businessConflictsTotal.add(1, {
          route,
          status: String(res.status),
          reason: parseProblemCode(res),
        });
      }
    } else if (expectedStatuses.indexOf(res.status) === -1) {
      unexpectedFailuresTotal.add(1, {
        route,
        kind: family === 'network_error' ? 'network_error' : `http_${res.status}`,
        phase,
        traffic_class: trafficClass,
      });
    }
  }

  return res;
}

export function simulatorControlRequest(config, method, path, body) {
  const route = `SIM ${method} ${path}`;
  const phase = isWarmupPhase() ? 'warmup' : 'measure';
  const headers = {
    Accept: 'application/json',
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const res = http.request(
    method,
    `${config.simulatorUrl}${path}`,
    body !== undefined ? JSON.stringify(body) : null,
    {
      headers,
      tags: {
        name: route,
        route,
        traffic_class: 'simulator_control',
        phase,
      },
      timeout: '10s',
    },
  );

  if (!isWarmupPhase() && (res.status < 200 || res.status >= 300)) {
    unexpectedFailuresTotal.add(1, {
      route,
      kind: `sim_http_${res.status || 0}`,
      phase,
      traffic_class: 'simulator_control',
    });
  }

  return res;
}

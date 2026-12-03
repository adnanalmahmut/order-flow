import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { createApiProxy, redactTokens, trustedClientIp } from './proxy';

vi.mock('server-only', () => ({}));

interface Seen {
  method?: string;
  url?: string;
  headers: IncomingMessage['headers'];
  body: string;
}

let server: Server;
let origin: string;
let seen: Seen;
let reply: (res: import('node:http').ServerResponse) => void;

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      seen = { method: req.method, url: req.url, headers: req.headers, body };
      reply(res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

beforeEach(() => {
  reply = (res) => res.end('ok');
});

const TOKEN = 'edge-token-0123456789';
const app = 'https://shop.example.test';

describe('createApiProxy', () => {
  it('forwards method, path, query, body and cookies to the API origin', async () => {
    const proxy = createApiProxy({ apiOrigin: origin, edgeToken: TOKEN });
    const response = await proxy(
      new Request(`${app}/api/v1/cart/items/p1?x=1`, {
        method: 'PUT',
        headers: {
          cookie: '__Host-session=abc',
          origin: app,
          'content-type': 'application/json',
        },
        body: '{"quantity":2}',
      }),
    );
    expect(response.status).toBe(200);
    expect(seen).toMatchObject({
      method: 'PUT',
      url: '/api/v1/cart/items/p1?x=1',
      body: '{"quantity":2}',
    });
    expect(seen.headers).toMatchObject({
      cookie: '__Host-session=abc',
      origin: app,
    });
  });

  it('drops client-supplied forwarding headers and forwards the edge address only with the edge token', async () => {
    const proxy = createApiProxy({ apiOrigin: origin, edgeToken: TOKEN });
    const spoof = {
      'x-forwarded-for': '1.2.3.4',
      'x-real-ip': '1.2.3.4',
      forwarded: 'for=1.2.3.4',
      'x-orderflow-auth-client-ip': '1.2.3.4',
    };
    await proxy(new Request(`${app}/api/v1/stores`, { headers: spoof }));
    expect(seen.headers['x-forwarded-for']).toBeUndefined();
    expect(seen.headers['x-real-ip']).toBeUndefined();
    expect(seen.headers.forwarded).toBeUndefined();
    expect(seen.headers['x-orderflow-auth-client-ip']).toBeUndefined();

    await proxy(
      new Request(`${app}/api/v1/stores`, {
        headers: {
          'x-forwarded-for': '203.0.113.9',
          'x-orderflow-edge-token': 'wrong-token-000000000',
        },
      }),
    );
    expect(seen.headers['x-forwarded-for']).toBeUndefined();

    await proxy(
      new Request(`${app}/api/v1/stores`, {
        headers: {
          'x-forwarded-for': '203.0.113.9',
          'x-orderflow-edge-token': TOKEN,
        },
      }),
    );
    expect(seen.headers['x-forwarded-for']).toBe('203.0.113.9');
    expect(seen.headers['x-orderflow-edge-token']).toBeUndefined();
  });

  it('keeps every Set-Cookie header and marks responses private', async () => {
    reply = (res) => {
      res.setHeader('set-cookie', [
        '__Host-a=1; Path=/; Secure; HttpOnly',
        '__Host-b=2; Path=/; Secure; HttpOnly',
      ]);
      res.end('{}');
    };
    const response = await createApiProxy({ apiOrigin: origin })(
      new Request(`${app}/api/v1/stores`),
    );
    expect(response.headers.getSetCookie()).toEqual([
      '__Host-a=1; Path=/; Secure; HttpOnly',
      '__Host-b=2; Path=/; Secure; HttpOnly',
    ]);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('vary')).toContain('Cookie');
  });

  it('passes redirects through instead of following them', async () => {
    reply = (res) => {
      res.statusCode = 302;
      res.setHeader('location', 'https://shop.example.test/done');
      res.end();
    };
    const response = await createApiProxy({ apiOrigin: origin })(
      new Request(`${app}/api/auth/verify-email?token=t`),
    );
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe(
      'https://shop.example.test/done',
    );
  });

  it('removes session tokens from Better Auth JSON responses', async () => {
    reply = (res) => {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          token: 'secret',
          session: { id: 's', token: 'secret' },
          user: { id: 'u' },
        }),
      );
    };
    const response = await createApiProxy({ apiOrigin: origin })(
      new Request(`${app}/api/auth/get-session`),
    );
    expect(await response.json()).toEqual({
      session: { id: 's' },
      user: { id: 'u' },
    });
  });

  it('refuses webhooks and non-API paths', async () => {
    const proxy = createApiProxy({ apiOrigin: origin });
    expect(
      (
        await proxy(
          new Request(`${app}/api/webhooks/stripe`, {
            method: 'POST',
            body: '{}',
          }),
        )
      ).status,
    ).toBe(404);
    expect((await proxy(new Request(`${app}/admin`))).status).toBe(404);
  });

  it('answers 502 with a problem document when the API is unreachable', async () => {
    const response = await createApiProxy({ apiOrigin: 'http://127.0.0.1:9' })(
      new Request(`${app}/api/v1/stores`),
    );
    expect(response.status).toBe(502);
    expect(response.headers.get('content-type')).toBe(
      'application/problem+json',
    );
  });
});

describe('trustedClientIp', () => {
  it('accepts only a literal IP from a matching token', () => {
    const headers = (xff: string, token = TOKEN) =>
      new Headers({ 'x-forwarded-for': xff, 'x-orderflow-edge-token': token });
    expect(trustedClientIp(headers('198.51.100.7'), TOKEN)).toBe(
      '198.51.100.7',
    );
    expect(trustedClientIp(headers('1.1.1.1, 198.51.100.7'), TOKEN)).toBe(
      '198.51.100.7',
    );
    expect(trustedClientIp(headers('not-an-ip'), TOKEN)).toBeNull();
    expect(trustedClientIp(headers('198.51.100.7'), undefined)).toBeNull();
  });
});

describe('redactTokens', () => {
  it('removes token fields at any depth', () => {
    expect(
      redactTokens({ sessions: [{ id: 'a', token: 'x' }], token: 'y', n: 1 }),
    ).toEqual({ sessions: [{ id: 'a' }], n: 1 });
  });
});

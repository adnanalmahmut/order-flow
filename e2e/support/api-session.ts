import type { Browser } from '@playwright/test';

import { SEEDED_PASSWORD } from './auth';
import { paceAuth } from './auth-pacing';

export interface ApiResult<T = unknown> {
  status: number;
  data: T;
}

export interface ApiSession {
  call<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<ApiResult<T>>;
  ok<T = unknown>(method: string, path: string, body?: unknown): Promise<T>;
  close(): Promise<void>;
}

/**
 * A signed-in browser session on one application origin, for test setup that
 * has no UI in this application (for example an administrator's decision).
 * Requests go through the app's same-origin proxy, so the API's CSRF checks
 * and authorization apply exactly as they do to the UI.
 */
export async function apiSession(
  browser: Browser,
  origin: string,
  email: string,
  password = SEEDED_PASSWORD,
): Promise<ApiSession> {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  await page.goto(origin);
  const call = <T>(method: string, path: string, body?: unknown) =>
    page.evaluate(
      async ([m, p, b]) => {
        const response = await fetch(p, {
          method: m,
          headers:
            b === undefined ? {} : { 'content-type': 'application/json' },
          body: b === undefined ? undefined : JSON.stringify(b),
        });
        const text = await response.text();
        return {
          status: response.status,
          data: text ? (JSON.parse(text) as T) : (null as T),
        };
      },
      [method, path, body] as const,
    );
  const ok = async <T>(method: string, path: string, body?: unknown) => {
    const result = await call<T>(method, path, body);
    if (result.status >= 400)
      throw new Error(
        `${method} ${path}: ${result.status} ${JSON.stringify(result.data)}`,
      );
    return result.data;
  };
  // Better Auth rate-limits sign-in per address; wait it out like a person would.
  for (let attempt = 0; ; attempt++) {
    await paceAuth('sign-in');
    const signIn = await call('POST', '/api/auth/sign-in/email', {
      email,
      password,
    });
    if (signIn.status === 200) break;
    if (signIn.status !== 429 || attempt === 3) {
      await context.close();
      throw new Error(`Sign-in for ${email} failed: ${signIn.status}`);
    }
    await page.waitForTimeout(11_000);
  }
  return { call, ok, close: () => context.close() };
}

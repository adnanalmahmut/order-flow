import { describeError } from './messages';
import { ApiProblem, networkProblem } from './problem';
import { createQueryClient, shouldRetryQuery } from './query';

vi.mock('better-auth/client', () => ({ createAuthClient: () => ({}) }));
vi.mock('better-auth/client/plugins', () => ({
  adminClient: () => ({}),
  organizationClient: () => ({}),
}));

const { authAction } = await import('./auth');

describe('query retry policy', () => {
  it('retries only transient transport failures, at most twice', () => {
    expect(shouldRetryQuery(0, networkProblem())).toBe(true);
    expect(shouldRetryQuery(1, new ApiProblem(503, 'X', 'x', 'api'))).toBe(
      true,
    );
    expect(shouldRetryQuery(2, new ApiProblem(503, 'X', 'x', 'api'))).toBe(
      false,
    );
    expect(
      shouldRetryQuery(0, new ApiProblem(404, 'NOT_FOUND', 'x', 'api')),
    ).toBe(false);
    expect(
      shouldRetryQuery(0, new ApiProblem(500, 'INTERNAL', 'x', 'api')),
    ).toBe(false);
    expect(shouldRetryQuery(0, new Error('boom'))).toBe(false);
  });

  it('never retries mutations and reports 401s', async () => {
    const onUnauthorized = vi.fn();
    const client = createQueryClient({ onUnauthorized });
    expect(client.getDefaultOptions().mutations?.retry).toBe(false);
    const attempts = vi
      .fn()
      .mockRejectedValue(new ApiProblem(401, 'UNAUTHORIZED', 'x', 'api'));
    await expect(
      client
        .getMutationCache()
        .build(client, { mutationFn: attempts })
        .execute(undefined),
    ).rejects.toBeInstanceOf(ApiProblem);
    expect(attempts).toHaveBeenCalledTimes(1);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });
});

describe('describeError', () => {
  it('maps known codes to English and hides 5xx detail', () => {
    expect(
      describeError(
        new ApiProblem(
          401,
          'INVALID_EMAIL_OR_PASSWORD',
          'Invalid email or password',
          'auth',
        ),
      ),
    ).toBe('The email or password is incorrect.');
    expect(describeError(new ApiProblem(429, 'RATE', 'x', 'api'))).toBe(
      'Too many attempts. Wait a moment and try again.',
    );
    expect(
      describeError(new ApiProblem(500, 'INTERNAL', 'stack trace', 'api')),
    ).toBe('Something went wrong on our side. Try again shortly.');
    expect(
      describeError(
        new ApiProblem(409, 'SOMETHING_NEW', 'Store name already used.', 'api'),
      ),
    ).toBe('Store name already used.');
    expect(describeError(new Error('x'))).toBe(
      'Something went wrong. Try again.',
    );
  });
});

describe('authAction', () => {
  it('returns data or throws an ApiProblem', async () => {
    await expect(
      authAction(Promise.resolve({ data: { ok: true }, error: null })),
    ).resolves.toEqual({ ok: true });
    await expect(
      authAction(
        Promise.resolve({
          data: null,
          error: {
            status: 401,
            code: 'INVALID_EMAIL_OR_PASSWORD',
            message: 'Invalid',
          },
        }),
      ),
    ).rejects.toMatchObject({
      status: 401,
      code: 'INVALID_EMAIL_OR_PASSWORD',
      source: 'auth',
    });
    await expect(
      authAction(Promise.reject(new TypeError('fetch failed'))),
    ).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
  });
});

describe('safeReturnPath', async () => {
  const { safeReturnPath } = await import('./auth-events');
  it('keeps same-application paths only', () => {
    expect(safeReturnPath('/cart?x=1#top')).toBe('/cart?x=1#top');
    expect(safeReturnPath('//evil.example/x')).toBeNull();
    expect(safeReturnPath('https://evil.example')).toBeNull();
    expect(safeReturnPath('/\\evil.example')).toBeNull();
    expect(safeReturnPath('orders')).toBeNull();
    expect(safeReturnPath(undefined)).toBeNull();
  });
});

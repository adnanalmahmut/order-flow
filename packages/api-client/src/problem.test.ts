import { ApiProblem, networkProblem, problemFromResponse } from './problem';

const json = (
  body: unknown,
  status: number,
  type: string,
  headers: Record<string, string> = {},
) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': type, ...headers },
  });

describe('problemFromResponse', () => {
  it('reads RFC 9457 documents, including field errors and the request id', async () => {
    const problem = await problemFromResponse(
      json(
        {
          type: 'https://api.test/api/v1/problems/validation-error',
          title: 'Validation Error',
          status: 400,
          detail: 'Request validation failed',
          code: 'VALIDATION_ERROR',
          requestId: 'req-1',
          errors: [
            { path: 'name', code: 'too_small', message: 'Too short' },
            { bogus: true },
          ],
        },
        400,
        'application/problem+json',
      ),
    );
    expect(problem).toBeInstanceOf(ApiProblem);
    expect(problem).toMatchObject({
      status: 400,
      code: 'VALIDATION_ERROR',
      source: 'api',
      requestId: 'req-1',
    });
    expect(problem.errors).toEqual([
      { path: 'name', code: 'too_small', message: 'Too short' },
    ]);
  });

  it('normalizes Better Auth errors', async () => {
    const problem = await problemFromResponse(
      json(
        {
          code: 'INVALID_EMAIL_OR_PASSWORD',
          message: 'Invalid email or password',
        },
        401,
        'application/json',
        {
          'x-request-id': 'req-2',
        },
      ),
    );
    expect(problem).toMatchObject({
      status: 401,
      code: 'INVALID_EMAIL_OR_PASSWORD',
      source: 'auth',
      requestId: 'req-2',
    });
  });

  it('never surfaces server text for 5xx responses', async () => {
    const problem = await problemFromResponse(
      json(
        { code: 'INTERNAL', detail: 'stack trace here' },
        500,
        'application/problem+json',
      ),
    );
    expect(problem.detail).toBe('The service is temporarily unavailable.');
    expect(problem.isServerError).toBe(true);
  });

  it('tolerates non-JSON bodies', async () => {
    const problem = await problemFromResponse(
      new Response('<html>', { status: 502, statusText: 'Bad Gateway' }),
    );
    expect(problem).toMatchObject({ status: 502, code: 'HTTP_502' });
  });

  it('describes network failures without a status', () => {
    expect(networkProblem()).toMatchObject({
      status: 0,
      source: 'network',
      isServerError: true,
    });
  });
});

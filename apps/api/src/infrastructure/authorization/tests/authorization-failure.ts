import { expect } from 'vitest';
import { AuthorizationFailedException } from '../exceptions/authorization-failed.exception.js';

type FailureReason = AuthorizationFailedException['reason'];

function assertAuthorizationFailure(
  error: unknown,
  reason: FailureReason,
): AuthorizationFailedException {
  expect(error).toBeInstanceOf(AuthorizationFailedException);

  const failure = error as AuthorizationFailedException;

  expect(failure.reason).toBe(reason);
  expect(failure.getStatus()).toBe(500);
  expect(failure.getResponse()).toMatchObject({
    code: 'AUTHORIZATION_FAILED',
    error: 'Internal Server Error',
    message: 'Authorization could not be completed',
  });

  return failure;
}

export function expectAuthorizationFailure(
  run: () => unknown,
  reason: FailureReason,
): AuthorizationFailedException {
  try {
    run();
  } catch (error) {
    return assertAuthorizationFailure(error, reason);
  }

  expect.unreachable(`expected AuthorizationFailedException(${reason})`);
}

export async function expectAuthorizationFailureAsync(
  run: () => Promise<unknown>,
  reason: FailureReason,
): Promise<AuthorizationFailedException> {
  try {
    await run();
  } catch (error) {
    return assertAuthorizationFailure(error, reason);
  }

  expect.unreachable(`expected AuthorizationFailedException(${reason})`);
}

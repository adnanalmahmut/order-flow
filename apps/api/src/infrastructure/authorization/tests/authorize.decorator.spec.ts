import { describe, expect, it } from 'vitest';
import { AUTHORIZATION_POLICY_KEY } from '../authorization.constants.js';
import { AuthorizationGuard } from '../authorization.guard.js';
import type { AuthorizationPolicy } from '../authorization.types.js';
import { Authorize } from '../authorize.decorator.js';
import { AuthorizationFailedException } from '../exceptions/authorization-failed.exception.js';

const GUARDS_METADATA = '__guards__';

function readPolicy(target: object): AuthorizationPolicy {
  return Reflect.getMetadata(
    AUTHORIZATION_POLICY_KEY,
    target,
  ) as AuthorizationPolicy;
}

function readGuards(target: object): unknown[] {
  return (Reflect.getMetadata(GUARDS_METADATA, target) as unknown[]) ?? [];
}

describe('@Authorize', () => {
  it('stores frozen policy metadata and attaches AuthorizationGuard', () => {
    const source = {
      scope: 'platform' as const,
      permissions: { user: ['list'] as string[] },
    };

    class Target {
      @Authorize(source as never)
      handler(this: void) {}
    }

    const stored = readPolicy(Target.prototype.handler);
    expect(stored).toEqual({
      scope: 'platform',
      permissions: { user: ['list'] },
    });
    expect(Object.isFrozen(stored)).toBe(true);
    expect(readGuards(Target.prototype.handler)).toContain(AuthorizationGuard);

    source.permissions.user.push('delete');
    expect(readPolicy(Target.prototype.handler)).toEqual({
      scope: 'platform',
      permissions: { user: ['list'] },
    });
  });

  it.each([
    ['unknown scope', { scope: 'tenant', permissions: { user: ['list'] } }],
    ['empty permissions', { scope: 'platform', permissions: {} }],
    ['unknown action', { scope: 'platform', permissions: { user: ['fly'] } }],
    [
      'cross-scope resource',
      { scope: 'organization', permissions: { user: ['list'] } },
    ],
  ])('rejects %s at decoration time', (_label, policy) => {
    expect(() => Authorize(policy as never)).toThrow(
      AuthorizationFailedException,
    );
  });
});

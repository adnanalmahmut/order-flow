import { afterEach, expect, it, vi } from 'vitest';
import { authConfig } from '../../../config/index.js';

afterEach(() => vi.unstubAllEnvs());

it.each([
  [undefined, false],
  ['false', false],
  ['true', true],
])('configures self-service creation from %s as %s', (value, expected) => {
  vi.stubEnv('BETTER_AUTH_SECRET', 'test-only-secret-at-least-32-characters');
  vi.stubEnv('BETTER_AUTH_URL', 'http://localhost:4000');
  vi.stubEnv('BETTER_AUTH_ALLOW_USER_TO_CREATE_ORGANIZATION', value);
  expect(authConfig().allowUserToCreateOrganization).toBe(expected);
});

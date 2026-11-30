import { afterEach, expect, it, vi } from 'vitest';
import { authConfig } from '../../../config/index.js';

afterEach(() => vi.unstubAllEnvs());

it('does not expose a global env toggle to allow self-service organization creation', () => {
  vi.stubEnv('BETTER_AUTH_SECRET', 'test-only-secret-at-least-32-characters');
  vi.stubEnv('BETTER_AUTH_URL', 'http://localhost:4000');
  vi.stubEnv('BETTER_AUTH_ALLOW_USER_TO_CREATE_ORGANIZATION', 'true');

  expect(authConfig()).not.toHaveProperty('allowUserToCreateOrganization');
});

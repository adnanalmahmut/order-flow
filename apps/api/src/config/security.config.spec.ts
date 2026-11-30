import { afterEach, describe, expect, it, vi } from 'vitest';
import securityConfig from './security.config.js';

describe('securityConfig', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('parses one validated array from the canonical environment setting', () => {
    vi.stubEnv(
      'TRUSTED_ORIGINS',
      ' http://localhost:3000, https://app.example.test ,,http://localhost:3000 ',
    );
    expect(securityConfig().trustedOrigins).toEqual([
      'http://localhost:3000',
      'https://app.example.test',
    ]);
  });

  it.each([
    undefined,
    '',
    ' , ',
    '*',
    'https://*.example.test',
    'https://app.example.test/path',
    'https://app.example.test/',
    'https://app.example.test?query=value',
    'https://app.example.test#fragment',
    'https://user:placeholder@app.example.test',
    'ftp://app.example.test',
    'null',
  ])('rejects missing or invalid trusted origins: %s', (value) => {
    vi.stubEnv('TRUSTED_ORIGINS', value);
    expect(() => securityConfig()).toThrow();
  });
});

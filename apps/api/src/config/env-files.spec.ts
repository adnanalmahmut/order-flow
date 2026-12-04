import { describe, expect, it } from 'vitest';

import { envFileOptions } from './env-files.js';

describe('envFileOptions', () => {
  it('reads the local .env files by default', () => {
    expect(envFileOptions({})).toEqual({
      envFilePath: ['.env', 'apps/api/.env'],
    });
  });

  it('ignores env files only when explicitly told to', () => {
    expect(envFileOptions({ ORDERFLOW_IGNORE_ENV_FILE: 'true' })).toEqual({
      ignoreEnvFile: true,
    });
    expect(envFileOptions({ ORDERFLOW_IGNORE_ENV_FILE: '1' })).toEqual({
      envFilePath: ['.env', 'apps/api/.env'],
    });
  });
});

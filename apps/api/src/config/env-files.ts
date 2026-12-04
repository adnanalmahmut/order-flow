import type { ConfigModuleOptions } from '@nestjs/config';

/**
 * Where ConfigModule reads environment files. The integration and end-to-end
 * suites set ORDERFLOW_IGNORE_ENV_FILE=true (inherited by the API, worker and
 * CLI processes they start), so a developer's local apps/api/.env, for
 * example the full-stack demo settings, never leaks into test configuration.
 * Validation is unchanged: every value still passes the same schemas.
 */
export function envFileOptions(
  env: NodeJS.ProcessEnv = process.env,
): Pick<ConfigModuleOptions, 'envFilePath' | 'ignoreEnvFile'> {
  return env.ORDERFLOW_IGNORE_ENV_FILE === 'true'
    ? { ignoreEnvFile: true }
    : { envFilePath: ['.env', 'apps/api/.env'] };
}

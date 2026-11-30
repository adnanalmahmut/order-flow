import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import {
  RedisContainer,
  type StartedRedisContainer,
} from '@testcontainers/redis';

let postgresContainer: StartedPostgreSqlContainer | null = null;
let redisContainer: StartedRedisContainer | null = null;

export interface TestContainersContext {
  databaseUrl: string;
  redisUrl: string;
}

/**
 * Starts Postgres and Redis containers in parallel and returns dynamic connection URLs.
 */
export async function startContainers(): Promise<TestContainersContext> {
  const [startedPg, startedRedis] = await Promise.all([
    !postgresContainer
      ? new PostgreSqlContainer('postgres:17-alpine')
          .withDatabase('order_flow_test')
          .withUsername('test_user')
          .withPassword('test_pass')
          .start()
      : postgresContainer,
    !redisContainer
      ? new RedisContainer('redis:8-alpine').start()
      : redisContainer,
  ]);

  postgresContainer = startedPg;
  redisContainer = startedRedis;

  return {
    databaseUrl: postgresContainer.getConnectionUri(),
    redisUrl: redisContainer.getConnectionUrl(),
  };
}

/**
 * Stops and cleans up temporary containers.
 */
export async function stopContainers(): Promise<void> {
  await Promise.all([postgresContainer?.stop(), redisContainer?.stop()]);

  postgresContainer = null;
  redisContainer = null;
}

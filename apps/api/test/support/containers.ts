import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';

let postgresContainer: StartedPostgreSqlContainer | null = null;

export interface TestContainersContext {
  databaseUrl: string;
}

/**
 * Starts PostgreSQL container and returns its connection URL.
 */
export async function startContainers(): Promise<TestContainersContext> {
  if (!postgresContainer) {
    postgresContainer = await new PostgreSqlContainer('postgres:17-alpine')
      .withDatabase('order_flow_test')
      .withUsername('test_user')
      .withPassword('test_pass')
      .start();
  }

  return {
    databaseUrl: postgresContainer.getConnectionUri(),
  };
}

/**
 * Stops and cleans up temporary containers.
 */
export async function stopContainers(): Promise<void> {
  await postgresContainer?.stop();
  postgresContainer = null;
}

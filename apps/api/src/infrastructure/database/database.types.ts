import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

import type { appRelations } from '../../database.schema.js';

export type Database = NodePgDatabase<typeof appRelations>;
export type DatabaseTransaction = Parameters<
  Parameters<Database['transaction']>[0]
>[0];
export type DatabaseExecutor = Pick<
  Database,
  'select' | 'insert' | 'update' | 'delete' | 'execute'
>;

import { randomUUID } from 'node:crypto';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import { provisionOrganization } from '../../src/infrastructure/authentication/provision-organization.js';
import { stores } from '../../src/modules/stores/stores.tables.js';

export function seedStore(
  db: Database,
  ownerUserId: string,
  status: 'draft' | 'active' | 'suspended' = 'draft',
) {
  return db.transaction(async (tx) => {
    const id = randomUUID();
    const name = 'Fixture Market';
    const slug = 'fixture-' + id;
    const organizationId = await provisionOrganization(
      tx,
      ownerUserId,
      name,
      slug,
    );
    const [row] = await tx
      .insert(stores)
      .values({
        id,
        ownerUserId,
        organizationId,
        name,
        slug,
        description: 'Store fixture description',
        status,
      })
      .returning();
    return row!;
  });
}

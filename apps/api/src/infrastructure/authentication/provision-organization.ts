import { randomUUID } from 'node:crypto';
import type { DatabaseTransaction } from '../database/database.types.js';
import { member, organization } from '../database/schema/auth.schema.js';

export async function provisionOrganization(
  tx: DatabaseTransaction,
  ownerUserId: string,
  name: string,
  slug: string,
) {
  const id = randomUUID();
  const createdAt = new Date();
  await tx.insert(organization).values({ id, name, slug, createdAt });
  await tx.insert(member).values({
    id: randomUUID(),
    organizationId: id,
    userId: ownerUserId,
    role: 'owner',
    createdAt,
  });
  return id;
}

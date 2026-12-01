import { randomUUID } from 'node:crypto';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import {
  products,
  categories,
} from '../../src/modules/catalog/catalog.tables.js';
export async function seedProduct(
  db: Database,
  store: { id: string; organizationId: string },
  priceMinor = 159,
) {
  const id = randomUUID(),
    categoryId = randomUUID();
  await db.insert(categories).values({ id: categoryId, name: categoryId });
  const [row] = await db
    .insert(products)
    .values({
      id,
      storeId: store.id,
      organizationId: store.organizationId,
      categoryId,
      sku: id,
      name: 'Apples',
      slug: 'apples-' + id,
      description: 'Fresh apples',
      priceMinor,
      status: 'active',
    })
    .returning();
  return row!;
}

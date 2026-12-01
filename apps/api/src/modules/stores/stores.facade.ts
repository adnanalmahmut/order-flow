import { Injectable } from '@nestjs/common';
import { StoresRepository } from './stores.repository.js';
import type {
  Database,
  DatabaseTransaction,
} from '../../infrastructure/database/database.types.js';
import type { stores } from './stores.tables.js';

@Injectable()
export class StoresFacade {
  constructor(private readonly repository: StoresRepository) {}

  directory(executor: Pick<Database, 'select'>) {
    return this.repository.directory(executor);
  }
  async organizationStoreId(organizationId: string) {
    return (await this.repository.byOrganization(organizationId)).id;
  }

  provisionedIdentity(tx: DatabaseTransaction, id: string) {
    return this.repository.provisionedIdentity(tx, id);
  }

  hasStore(tx: DatabaseTransaction, ownerUserId: string) {
    return this.repository.hasStore(tx, ownerUserId);
  }

  createDraft(
    tx: DatabaseTransaction,
    values: Pick<
      typeof stores.$inferInsert,
      'id' | 'organizationId' | 'ownerUserId' | 'name' | 'slug' | 'description'
    >,
  ) {
    return this.repository.createDraft(tx, values);
  }

  async activeStore(slug: string) {
    const {
      id,
      name,
      description,
      currency,
      slug: publicSlug,
    } = await this.repository.publicBySlug(slug);
    return { id, name, description, currency, slug: publicSlug };
  }

  lockByIdsForCheckout(tx: DatabaseTransaction, ids: readonly string[]) {
    return this.repository.lockByIdsForCheckout(tx, ids);
  }
}

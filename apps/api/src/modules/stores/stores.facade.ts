import { Injectable } from '@nestjs/common';
import { StoresRepository } from './stores.repository.js';
import type { DatabaseTransaction } from '../../infrastructure/database/database.types.js';
import type { stores } from './stores.tables.js';

@Injectable()
export class StoresFacade {
  constructor(private readonly repository: StoresRepository) {}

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
}

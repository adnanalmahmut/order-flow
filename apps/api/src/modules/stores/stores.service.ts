import { Injectable } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import type { z } from 'zod';
import { StoresFacade } from './stores.facade.js';
import { StoresRepository } from './stores.repository.js';
import type { storePageQuery, storeProfileSchema } from './stores.schemas.js';
import type { stores } from './stores.tables.js';

type Store = typeof stores.$inferSelect;
function publicView({ id, name, description, slug }: Store) {
  return { id, name, description, slug, currency: 'USD' as const };
}
function managedView(row: Store) {
  return {
    ...publicView(row),
    status: row.status,
    ownerUserId: row.ownerUserId,
    organizationId: row.organizationId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

@Injectable()
export class StoresService {
  constructor(
    private readonly repo: StoresRepository,
    private readonly facade: StoresFacade,
    private readonly logger: PinoLogger,
  ) {}
  async publicList(query: z.infer<typeof storePageQuery>) {
    const page = await this.repo.list(query, true);
    return { ...page, items: page.items.map(publicView) };
  }
  async adminList(query: z.infer<typeof storePageQuery>) {
    const page = await this.repo.list(query, false);
    return { ...page, items: page.items.map(managedView) };
  }
  async publicStore(slug: string) {
    return this.facade.activeStore(slug);
  }
  async inspect(id: string) {
    return managedView(await this.repo.byId(id));
  }
  async tenantStore(organizationId: string) {
    return managedView(await this.repo.byOrganization(organizationId));
  }
  async update(
    organizationId: string,
    fields: z.infer<typeof storeProfileSchema>,
  ) {
    return this.record(
      await this.repo.updateProfile(organizationId, fields),
      'store_profile_updated',
    );
  }
  async publish(organizationId: string, ownerId: string) {
    return this.record(
      await this.repo.publish(organizationId, ownerId),
      'store_published',
    );
  }
  async suspend(id: string) {
    return this.record(await this.repo.suspend(id), 'store_suspended');
  }
  async reactivate(id: string) {
    return this.record(await this.repo.reactivate(id), 'store_reactivated');
  }
  private record(row: Store, event: string) {
    this.logger.info({ event, storeId: row.id, status: row.status });
    return managedView(row);
  }
}

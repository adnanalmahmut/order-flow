import { Injectable } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import type { z } from 'zod';
import { StoresFacade } from '../stores/stores.facade.js';
import { CatalogRepository } from './catalog.repository.js';
import type {
  catalogPageQuery,
  productInput,
  productPatch,
  productQuery,
} from './catalog.schemas.js';
@Injectable()
export class CatalogService {
  constructor(
    private readonly repo: CatalogRepository,
    private readonly stores: StoresFacade,
    private readonly logger: PinoLogger,
  ) {}
  categories(query: z.infer<typeof catalogPageQuery>, publicOnly: boolean) {
    return this.repo.categoryList(query, publicOnly);
  }
  async createCategory(name: string) {
    return this.record(
      'category_created',
      await this.repo.createCategory(name),
    );
  }
  async changeCategory(id: string, name?: string) {
    return this.record(
      name === undefined ? 'category_archived' : 'category_updated',
      await this.repo.changeCategory(id, name),
    );
  }
  list(query: z.infer<typeof productQuery>, organizationId?: string) {
    return this.repo.list(query, organizationId);
  }
  async storeProducts(slug: string, query: z.infer<typeof productQuery>) {
    return this.repo.list(
      query,
      undefined,
      (await this.stores.activeStore(slug)).id,
    );
  }
  read(id: string, organizationId?: string) {
    return this.repo.read(id, organizationId);
  }
  async create(org: string, input: z.infer<typeof productInput>) {
    return this.record('product_created', await this.repo.create(org, input));
  }
  async change(
    org: string,
    id: string,
    input: z.infer<typeof productPatch> | 'publish' | 'archive',
  ) {
    return this.record(
      typeof input === 'string' ? 'product_' + input : 'product_updated',
      await this.repo.modify(org, id, input),
    );
  }
  private record<T extends { id: string }>(event: string, row: T) {
    this.logger.info({ event, resourceId: row.id });
    return row;
  }
}

import { Injectable } from '@nestjs/common';
import type {
  DatabaseExecutor,
  DatabaseTransaction,
} from '../../infrastructure/database/database.types.js';
import { CatalogRepository } from './catalog.repository.js';
@Injectable()
export class CatalogFacade {
  constructor(private readonly repo: CatalogRepository) {}
  saleProducts(tx: DatabaseExecutor, ids: readonly string[]) {
    return this.repo.saleProducts(tx, ids);
  }
  productStoreIds(tx: DatabaseExecutor, productIds: readonly string[]) {
    return this.repo.productStoreIds(tx, productIds);
  }
  lockProductsForCheckout(tx: DatabaseTransaction, ids: readonly string[]) {
    return this.repo.lockProductsForCheckout(tx, ids);
  }
  tenantProductPage(
    tx: DatabaseExecutor,
    organizationId: string,
    limit: number,
    cursor?: string,
  ) {
    return this.repo.tenantProductPage(tx, organizationId, limit, cursor);
  }
  tenantProduct(tx: DatabaseExecutor, organizationId: string, id: string) {
    return this.repo.tenantProduct(tx, organizationId, id);
  }
}

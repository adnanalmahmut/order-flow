import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { and, asc, desc, eq, inArray, lt, ne, sql } from 'drizzle-orm';
import type { z } from 'zod';
import { hasDatabaseCode } from '../../infrastructure/database/database-errors.js';
import type {
  Database,
  DatabaseExecutor,
  DatabaseTransaction,
} from '../../infrastructure/database/database.types.js';
import { StoresFacade } from '../stores/stores.facade.js';
import { categories, products, productImages } from './catalog.tables.js';
import { CatalogException } from './catalog.exception.js';
import type {
  catalogPageQuery,
  productInput,
  productPatch,
  productQuery,
} from './catalog.schemas.js';

type Query = z.infer<typeof productQuery>;
type ImageInput = NonNullable<z.infer<typeof productInput>['images']>;
type Product = typeof products.$inferSelect;
function page<T extends { id: string }>(rows: T[], limit: number) {
  const items = rows.slice(0, limit);
  return { items, nextCursor: rows.length > limit ? items.at(-1)!.id : null };
}
@Injectable()
export class CatalogRepository {
  constructor(
    @InjectDrizzle() private readonly db: Database,
    private readonly stores: StoresFacade,
  ) {}
  private async write<T>(work: (tx: DatabaseTransaction) => Promise<T>) {
    try {
      return await this.db.transaction(work);
    } catch (error) {
      if (hasDatabaseCode(error, '23505'))
        throw new CatalogException('CATALOG_CONFLICT');
      throw error;
    }
  }
  async categoryList(
    { cursor, limit }: z.infer<typeof catalogPageQuery>,
    publicOnly: boolean,
  ) {
    const rows = await this.db
      .select()
      .from(categories)
      .where(
        and(
          cursor ? lt(categories.id, cursor) : undefined,
          publicOnly ? eq(categories.status, 'active') : undefined,
        ),
      )
      .orderBy(desc(categories.id))
      .limit(limit + 1);
    return page(rows, limit);
  }
  createCategory(name: string) {
    return this.write(async (tx) => {
      const [row] = await tx
        .insert(categories)
        .values({ id: randomUUID(), name })
        .returning();
      return row!;
    });
  }
  async changeCategory(id: string, name?: string) {
    return this.write(async (tx) => {
      const [category] = await tx
        .select()
        .from(categories)
        .where(eq(categories.id, id))
        .for('update');
      if (!category) throw new CatalogException('CATALOG_NOT_FOUND');
      if (category.status === 'archived')
        throw new CatalogException('CATALOG_CONFLICT');
      if (name === undefined) {
        const [used] = await tx
          .select({ id: products.id })
          .from(products)
          .where(
            and(eq(products.categoryId, id), ne(products.status, 'archived')),
          )
          .limit(1);
        if (used) throw new CatalogException('CATALOG_CONFLICT');
      }
      const [row] = await tx
        .update(categories)
        .set(name === undefined ? { status: 'archived' } : { name })
        .where(eq(categories.id, id))
        .returning();
      return row!;
    });
  }
  private async activeCategory(tx: DatabaseTransaction, id: string) {
    const [row] = await tx
      .select({ status: categories.status })
      .from(categories)
      .where(eq(categories.id, id))
      .for('share');
    if (!row) throw new CatalogException('CATALOG_NOT_FOUND');
    if (row.status !== 'active') throw new CatalogException('CATALOG_CONFLICT');
  }
  private async replaceImages(
    tx: DatabaseTransaction,
    id: string,
    images: ImageInput,
  ) {
    await tx.delete(productImages).where(eq(productImages.productId, id));
    if (images.length)
      await tx.insert(productImages).values(
        images.map((image, position) => ({
          productId: id,
          position,
          url: image.url,
          alt: image.alt ?? null,
        })),
      );
  }
  private async withImages(executor: DatabaseExecutor, rows: Product[]) {
    if (!rows.length) return [];
    const images = await executor
      .select()
      .from(productImages)
      .where(
        inArray(
          productImages.productId,
          rows.map((row) => row.id),
        ),
      )
      .orderBy(productImages.position);
    const byProduct = new Map<string, ImageInput>();
    for (const image of images) {
      const values = byProduct.get(image.productId) ?? [];
      values.push({ url: image.url, alt: image.alt });
      byProduct.set(image.productId, values);
    }
    return rows.map((row) => ({
      ...row,
      images: byProduct.get(row.id) ?? [],
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    }));
  }
  private visibleQuery() {
    const directory = this.stores.directory(this.db);
    return this.db
      .select({ product: products })
      .from(products)
      .innerJoin(
        directory,
        and(eq(products.storeId, directory.id), eq(directory.status, 'active')),
      );
  }
  async list(query: Query, organizationId?: string, storeScope?: string) {
    const filter = and(
      query.cursor ? lt(products.id, query.cursor) : undefined,
      query.categoryId ? eq(products.categoryId, query.categoryId) : undefined,
      query.storeId ? eq(products.storeId, query.storeId) : undefined,
      storeScope ? eq(products.storeId, storeScope) : undefined,
      query.search
        ? sql`to_tsvector('simple', ${products.name} || ' ' || ${products.description}) @@ plainto_tsquery('simple', ${query.search})`
        : undefined,
    );
    let rows: Product[];
    if (organizationId !== undefined)
      rows = await this.db
        .select()
        .from(products)
        .where(and(filter, eq(products.organizationId, organizationId)))
        .orderBy(desc(products.id))
        .limit(query.limit + 1);
    else
      rows = (
        await this.visibleQuery()
          .where(and(filter, eq(products.status, 'active')))
          .orderBy(desc(products.id))
          .limit(query.limit + 1)
      ).map((row) => row.product);
    const result = page(rows, query.limit);
    return { ...result, items: await this.withImages(this.db, result.items) };
  }
  async read(id: string, organizationId?: string) {
    const rows =
      organizationId !== undefined
        ? await this.db
            .select()
            .from(products)
            .where(
              and(
                eq(products.id, id),
                eq(products.organizationId, organizationId),
              ),
            )
        : (
            await this.visibleQuery().where(
              and(eq(products.id, id), eq(products.status, 'active')),
            )
          ).map((row) => row.product);
    if (!rows.length) throw new CatalogException('CATALOG_NOT_FOUND');
    return (await this.withImages(this.db, rows))[0]!;
  }
  async create(organizationId: string, input: z.infer<typeof productInput>) {
    const storeId = await this.stores.organizationStoreId(organizationId);
    return this.write(async (tx) => {
      await this.activeCategory(tx, input.categoryId);
      const id = randomUUID();
      const slug =
        (input.name
          .normalize('NFKD')
          .replace(/\p{M}/gu, '')
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '') || 'product') +
        '-' +
        id;
      const { images, ...fields } = input;
      const [row] = await tx
        .insert(products)
        .values({ ...fields, id, organizationId, storeId, slug })
        .returning();
      if (images?.length) await this.replaceImages(tx, id, images);
      return (await this.withImages(tx, [row!]))[0]!;
    });
  }
  async modify(
    organizationId: string,
    id: string,
    change: z.infer<typeof productPatch> | 'publish' | 'archive',
  ) {
    return this.write(async (tx) => {
      const scope = and(
        eq(products.organizationId, organizationId),
        eq(products.id, id),
      );
      const [current] = await tx
        .select()
        .from(products)
        .where(scope)
        .for('update');
      if (!current) throw new CatalogException('CATALOG_NOT_FOUND');
      if (
        current.status === 'archived' ||
        (change === 'publish' && current.status !== 'draft')
      )
        throw new CatalogException('CATALOG_CONFLICT');
      const { images, ...fields } =
        typeof change === 'string'
          ? {
              images: undefined,
              status:
                change === 'publish'
                  ? ('active' as const)
                  : ('archived' as const),
            }
          : change;
      if ('categoryId' in fields && fields.categoryId)
        await this.activeCategory(tx, fields.categoryId);
      const [row] = await tx
        .update(products)
        .set({ ...fields, updatedAt: new Date() })
        .where(scope)
        .returning();
      if (images) await this.replaceImages(tx, id, images);
      return (await this.withImages(tx, [row!]))[0]!;
    });
  }

  async saleProducts(executor: DatabaseExecutor, ids: readonly string[]) {
    if (ids.length > 100)
      throw new RangeError('Product batch exceeds 100 IDs.');
    if (!ids.length) return [];
    const directory = this.stores.directory(executor);
    return executor
      .select({
        id: products.id,
        organizationId: products.organizationId,
        name: products.name,
        sku: products.sku,
        priceMinor: products.priceMinor,
        storeId: products.storeId,
        storeName: directory.name,
        storeSlug: directory.slug,
        saleStatus: sql<
          'available' | 'store_unavailable' | 'product_unavailable'
        >`case when ${directory.status} <> 'active' then 'store_unavailable' when ${products.status} <> 'active' then 'product_unavailable' else 'available' end`,
      })
      .from(products)
      .innerJoin(directory, eq(directory.id, products.storeId))
      .where(inArray(products.id, [...ids]));
  }

  async productStoreIds(
    executor: DatabaseExecutor,
    productIds: readonly string[],
  ) {
    const uniqueIds = [...new Set(productIds.map((id) => id.toLowerCase()))];
    if (uniqueIds.length > 100) {
      throw new RangeError('Product batch exceeds 100 IDs.');
    }
    if (!uniqueIds.length) return [];
    const rows = await executor
      .select({ storeId: products.storeId })
      .from(products)
      .where(inArray(products.id, uniqueIds));
    return [...new Set(rows.map((row) => row.storeId))];
  }

  async lockProductsForCheckout(
    tx: DatabaseTransaction,
    ids: readonly string[],
  ) {
    const uniqueSorted = [...new Set(ids.map((id) => id.toLowerCase()))].sort(
      (a, b) => (a < b ? -1 : a > b ? 1 : 0),
    );
    if (uniqueSorted.length > 100) {
      throw new RangeError('Product batch exceeds 100 IDs.');
    }
    if (!uniqueSorted.length) return [];
    return tx
      .select({
        id: products.id,
        organizationId: products.organizationId,
        storeId: products.storeId,
        sku: products.sku,
        name: products.name,
        priceMinor: products.priceMinor,
        currency: products.currency,
        status: products.status,
      })
      .from(products)
      .where(inArray(products.id, uniqueSorted))
      .orderBy(asc(products.id))
      .for('share');
  }
  async tenantProductPage(
    executor: DatabaseExecutor,
    organizationId: string,
    limit: number,
    cursor?: string,
  ) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new RangeError('Invalid product page size.');
    const rows = await executor
      .select({
        id: products.id,
        organizationId: products.organizationId,
        storeId: products.storeId,
      })
      .from(products)
      .where(
        and(
          eq(products.organizationId, organizationId),
          cursor ? lt(products.id, cursor) : undefined,
        ),
      )
      .orderBy(desc(products.id))
      .limit(limit + 1);
    return page(rows, limit);
  }

  async tenantProduct(
    executor: DatabaseExecutor,
    organizationId: string,
    id: string,
  ) {
    const [row] = await executor
      .select({
        id: products.id,
        storeId: products.storeId,
        organizationId: products.organizationId,
      })
      .from(products)
      .where(
        and(eq(products.organizationId, organizationId), eq(products.id, id)),
      );
    if (!row) throw new CatalogException('CATALOG_NOT_FOUND');
    return row;
  }
}

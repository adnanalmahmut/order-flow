import {
  Body,
  Controller,
  Get,
  Patch,
  Post,
  Param,
  Query,
  ParseUUIDPipe,
  HttpCode,
  SerializeOptions,
} from '@nestjs/common';
import {
  ApiCreatedResponse,
  ApiOkResponse,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { AllowAnonymous } from '@thallesp/nestjs-better-auth';
import type { z } from 'zod';
import { Authorize } from '../../infrastructure/authorization/authorize.decorator.js';
import { ApiProblemResponses } from '../../openapi/problem-responses.js';
import {
  catalogPageQuery,
  categoryInput,
  categoryPage,
  categorySchema,
  catalogAction,
  productInput,
  productPatch,
  productQuery,
  publicProductSchema,
  managedProductSchema,
  publicProductsPage,
  managedProductsPage,
} from './catalog.schemas.js';
import { CatalogService } from './catalog.service.js';
@ApiTags('PublicCatalog')
@ApiProblemResponses({ 400: 'Invalid request', 404: 'Resource not found' })
@AllowAnonymous()
@Controller('')
export class PublicCatalogController {
  constructor(private readonly service: CatalogService) {}
  @Get('categories')
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
  })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  @ApiOkResponse({ standardSchema: categoryPage })
  @SerializeOptions({ schema: categoryPage })
  categories(
    @Query({ schema: catalogPageQuery })
    query: z.infer<typeof catalogPageQuery>,
  ) {
    return this.service.categories(query, true);
  }
  @Get('products')
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
  })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  @ApiQuery({ name: 'categoryId', required: false, type: String })
  @ApiQuery({ name: 'storeId', required: false, type: String })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiOkResponse({ standardSchema: publicProductsPage })
  @SerializeOptions({ schema: publicProductsPage })
  products(
    @Query({ schema: productQuery }) query: z.infer<typeof productQuery>,
  ) {
    return this.service.list(query);
  }
  @Get('products/:id')
  @ApiOkResponse({ standardSchema: publicProductSchema })
  @SerializeOptions({ schema: publicProductSchema })
  read(@Param('id', ParseUUIDPipe) id: string) {
    return this.service.read(id);
  }
  @Get('stores/:slug/products')
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
  })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  @ApiQuery({ name: 'categoryId', required: false, type: String })
  @ApiQuery({ name: 'storeId', required: false, type: String })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiOkResponse({ standardSchema: publicProductsPage })
  @SerializeOptions({ schema: publicProductsPage })
  storeProducts(
    @Param('slug') slug: string,
    @Query({ schema: productQuery }) query: z.infer<typeof productQuery>,
  ) {
    return this.service.storeProducts(slug, query);
  }
}
@ApiTags('CategoryAdmin')
@ApiProblemResponses({ 400: 'Invalid request', 404: 'Resource not found' })
@ApiProblemResponses({ 401: 'Authentication required', 403: 'Access denied' })
@Controller('admin/categories')
export class CategoryAdminController {
  constructor(private readonly service: CatalogService) {}
  @Get('')
  @Authorize({ scope: 'platform', permissions: { category: ['manage'] } })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
  })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  @ApiOkResponse({ standardSchema: categoryPage })
  @SerializeOptions({ schema: categoryPage })
  list(
    @Query({ schema: catalogPageQuery })
    query: z.infer<typeof catalogPageQuery>,
  ) {
    return this.service.categories(query, false);
  }
  @Post('')
  @Authorize({ scope: 'platform', permissions: { category: ['manage'] } })
  @ApiProblemResponses({ 409: 'Conflicting state' })
  @ApiCreatedResponse({ standardSchema: categorySchema })
  @SerializeOptions({ schema: categorySchema })
  create(@Body({ schema: categoryInput }) body: z.infer<typeof categoryInput>) {
    return this.service.createCategory(body.name);
  }
  @Patch(':id')
  @Authorize({ scope: 'platform', permissions: { category: ['manage'] } })
  @ApiProblemResponses({ 409: 'Conflicting state' })
  @ApiOkResponse({ standardSchema: categorySchema })
  @SerializeOptions({ schema: categorySchema })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body({ schema: categoryInput }) body: z.infer<typeof categoryInput>,
  ) {
    return this.service.changeCategory(id, body.name);
  }
  @Post(':id/archive')
  @Authorize({ scope: 'platform', permissions: { category: ['manage'] } })
  @HttpCode(200)
  @ApiProblemResponses({ 409: 'Conflicting state' })
  @ApiOkResponse({ standardSchema: categorySchema })
  @SerializeOptions({ schema: categorySchema })
  archive(
    @Param('id', ParseUUIDPipe) id: string,
    @Body({ schema: catalogAction }) _body: unknown,
  ) {
    return this.service.changeCategory(id);
  }
}
@ApiTags('MerchantCatalog')
@ApiProblemResponses({ 400: 'Invalid request', 404: 'Resource not found' })
@ApiProblemResponses({ 401: 'Authentication required', 403: 'Access denied' })
@Controller('organizations/:organizationId/products')
export class MerchantCatalogController {
  constructor(private readonly service: CatalogService) {}
  @Get('')
  @Authorize({ scope: 'organization', permissions: { product: ['read'] } })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
  })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  @ApiQuery({ name: 'categoryId', required: false, type: String })
  @ApiQuery({ name: 'storeId', required: false, type: String })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiOkResponse({ standardSchema: managedProductsPage })
  @SerializeOptions({ schema: managedProductsPage })
  list(
    @Param('organizationId') org: string,
    @Query({ schema: productQuery }) query: z.infer<typeof productQuery>,
  ) {
    return this.service.list(query, org);
  }
  @Get(':id')
  @Authorize({ scope: 'organization', permissions: { product: ['read'] } })
  @ApiOkResponse({ standardSchema: managedProductSchema })
  @SerializeOptions({ schema: managedProductSchema })
  read(
    @Param('organizationId') org: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.service.read(id, org);
  }
  @Post('')
  @Authorize({ scope: 'organization', permissions: { product: ['manage'] } })
  @ApiProblemResponses({ 409: 'Conflicting state' })
  @ApiCreatedResponse({ standardSchema: managedProductSchema })
  @SerializeOptions({ schema: managedProductSchema })
  create(
    @Param('organizationId') org: string,
    @Body({ schema: productInput }) body: z.infer<typeof productInput>,
  ) {
    return this.service.create(org, body);
  }
  @Patch(':id')
  @Authorize({ scope: 'organization', permissions: { product: ['manage'] } })
  @ApiProblemResponses({ 409: 'Conflicting state' })
  @ApiOkResponse({ standardSchema: managedProductSchema })
  @SerializeOptions({ schema: managedProductSchema })
  update(
    @Param('organizationId') org: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body({ schema: productPatch }) body: z.infer<typeof productPatch>,
  ) {
    return this.service.change(org, id, body);
  }
  @Post(':id/publish')
  @Authorize({ scope: 'organization', permissions: { product: ['manage'] } })
  @HttpCode(200)
  @ApiProblemResponses({ 409: 'Conflicting state' })
  @ApiOkResponse({ standardSchema: managedProductSchema })
  @SerializeOptions({ schema: managedProductSchema })
  publish(
    @Param('organizationId') org: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body({ schema: catalogAction }) _body: unknown,
  ) {
    return this.service.change(org, id, 'publish');
  }
  @Post(':id/archive')
  @Authorize({ scope: 'organization', permissions: { product: ['manage'] } })
  @HttpCode(200)
  @ApiProblemResponses({ 409: 'Conflicting state' })
  @ApiOkResponse({ standardSchema: managedProductSchema })
  @SerializeOptions({ schema: managedProductSchema })
  archive(
    @Param('organizationId') org: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body({ schema: catalogAction }) _body: unknown,
  ) {
    return this.service.change(org, id, 'archive');
  }
}

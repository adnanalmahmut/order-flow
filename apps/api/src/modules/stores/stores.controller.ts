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
import { ApiOkResponse, ApiQuery, ApiTags } from '@nestjs/swagger';
import {
  AllowAnonymous,
  Session,
  type UserSession,
} from '@thallesp/nestjs-better-auth';
import type { z } from 'zod';
import { Authorize } from '../../infrastructure/authorization/authorize.decorator.js';
import { ApiProblemResponses } from '../../openapi/problem-responses.js';
import {
  publicStoreSchema,
  managedStoreSchema,
  storePageQuery,
  publicStorePage,
  managedStorePage,
  storeProfileSchema,
  storeActionSchema,
} from './stores.schemas.js';
import { StoresService } from './stores.service.js';
@ApiTags('Stores')
@ApiProblemResponses({ 400: 'Invalid request', 404: 'Resource not found' })
@AllowAnonymous()
@Controller('stores')
export class PublicStoresController {
  constructor(private readonly service: StoresService) {}
  @Get('')
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
  })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  @ApiOkResponse({ standardSchema: publicStorePage })
  @SerializeOptions({ schema: publicStorePage })
  list(
    @Query({ schema: storePageQuery }) query: z.infer<typeof storePageQuery>,
  ) {
    return this.service.publicList(query);
  }
  @Get(':slug')
  @ApiOkResponse({ standardSchema: publicStoreSchema })
  @SerializeOptions({ schema: publicStoreSchema })
  read(@Param('slug') slug: string) {
    return this.service.publicStore(slug);
  }
}
@ApiTags('Store management')
@ApiProblemResponses({ 400: 'Invalid request', 404: 'Resource not found' })
@ApiProblemResponses({ 401: 'Authentication required', 403: 'Access denied' })
@Controller('organizations/:organizationId/store')
export class OrganizationStoreController {
  constructor(private readonly service: StoresService) {}
  @Get('')
  @Authorize({ scope: 'organization', permissions: { store: ['read'] } })
  @ApiOkResponse({ standardSchema: managedStoreSchema })
  @SerializeOptions({ schema: managedStoreSchema })
  read(@Param('organizationId') organizationId: string) {
    return this.service.tenantStore(organizationId);
  }
  @Patch('')
  @Authorize({ scope: 'organization', permissions: { store: ['update'] } })
  @ApiProblemResponses({ 409: 'Conflicting state' })
  @ApiOkResponse({ standardSchema: managedStoreSchema })
  @SerializeOptions({ schema: managedStoreSchema })
  update(
    @Param('organizationId') organizationId: string,
    @Body({ schema: storeProfileSchema })
    body: z.infer<typeof storeProfileSchema>,
  ) {
    return this.service.update(organizationId, body);
  }
  @Post('publish')
  @Authorize({ scope: 'organization', permissions: { store: ['publish'] } })
  @HttpCode(200)
  @ApiProblemResponses({ 409: 'Conflicting state' })
  @ApiOkResponse({ standardSchema: managedStoreSchema })
  @SerializeOptions({ schema: managedStoreSchema })
  publish(
    @Param('organizationId') organizationId: string,
    @Session() session: UserSession,
    @Body({ schema: storeActionSchema }) _body: unknown,
  ) {
    return this.service.publish(organizationId, session.user.id);
  }
}
@ApiTags('Store administration')
@ApiProblemResponses({ 400: 'Invalid request', 404: 'Resource not found' })
@ApiProblemResponses({ 401: 'Authentication required', 403: 'Access denied' })
@Controller('admin/stores')
export class AdminStoresController {
  constructor(private readonly service: StoresService) {}
  @Get('')
  @Authorize({ scope: 'platform', permissions: { store: ['inspect'] } })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
  })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  @ApiOkResponse({ standardSchema: managedStorePage })
  @SerializeOptions({ schema: managedStorePage })
  list(
    @Query({ schema: storePageQuery }) query: z.infer<typeof storePageQuery>,
  ) {
    return this.service.adminList(query);
  }
  @Get(':id')
  @Authorize({ scope: 'platform', permissions: { store: ['inspect'] } })
  @ApiOkResponse({ standardSchema: managedStoreSchema })
  @SerializeOptions({ schema: managedStoreSchema })
  read(@Param('id', ParseUUIDPipe) id: string) {
    return this.service.inspect(id);
  }
  @Post(':id/suspend')
  @Authorize({ scope: 'platform', permissions: { store: ['suspend'] } })
  @HttpCode(200)
  @ApiProblemResponses({ 409: 'Conflicting state' })
  @ApiOkResponse({ standardSchema: managedStoreSchema })
  @SerializeOptions({ schema: managedStoreSchema })
  suspend(
    @Param('id', ParseUUIDPipe) id: string,
    @Body({ schema: storeActionSchema }) _body: unknown,
  ) {
    return this.service.suspend(id);
  }
  @Post(':id/reactivate')
  @Authorize({ scope: 'platform', permissions: { store: ['reactivate'] } })
  @HttpCode(200)
  @ApiProblemResponses({ 409: 'Conflicting state' })
  @ApiOkResponse({ standardSchema: managedStoreSchema })
  @SerializeOptions({ schema: managedStoreSchema })
  reactivate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body({ schema: storeActionSchema }) _body: unknown,
  ) {
    return this.service.reactivate(id);
  }
}

import {
  Body,
  Controller,
  Get,
  Post,
  Param,
  Query,
  ParseUUIDPipe,
  HttpCode,
  SerializeOptions,
} from '@nestjs/common';
import { ApiOkResponse, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Session, type UserSession } from '@thallesp/nestjs-better-auth';
import type { z } from 'zod';
import { Authorize } from '../../infrastructure/authorization/authorize.decorator.js';
import { ApiProblemResponses } from '../../openapi/problem-responses.js';
import {
  stockSchema,
  movementSchema,
  adjustmentSchema,
  inventoryQuery,
  movementQuery,
  inventoryPage,
  movementsPage,
} from './inventory.schemas.js';
import { InventoryService } from './inventory.service.js';
@ApiTags('Inventory')
@ApiProblemResponses({ 400: 'Invalid request', 404: 'Resource not found' })
@ApiProblemResponses({ 401: 'Authentication required', 403: 'Access denied' })
@Controller('organizations/:organizationId/inventory')
export class InventoryController {
  constructor(private readonly service: InventoryService) {}
  @Get('')
  @Authorize({ scope: 'organization', permissions: { inventory: ['read'] } })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
  })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  @ApiOkResponse({ standardSchema: inventoryPage })
  @SerializeOptions({ schema: inventoryPage })
  list(
    @Param('organizationId') org: string,
    @Query({ schema: inventoryQuery }) query: z.infer<typeof inventoryQuery>,
  ) {
    return this.service.list(org, query);
  }
  @Get(':productId')
  @Authorize({ scope: 'organization', permissions: { inventory: ['read'] } })
  @ApiOkResponse({ standardSchema: stockSchema })
  @SerializeOptions({ schema: stockSchema })
  read(
    @Param('organizationId') org: string,
    @Param('productId', ParseUUIDPipe) id: string,
  ) {
    return this.service.read(org, id);
  }
  @Get(':productId/movements')
  @Authorize({ scope: 'organization', permissions: { inventory: ['read'] } })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
  })
  @ApiQuery({ name: 'cursor', required: false, type: Number })
  @ApiOkResponse({ standardSchema: movementsPage })
  @SerializeOptions({ schema: movementsPage })
  history(
    @Param('organizationId') org: string,
    @Param('productId', ParseUUIDPipe) id: string,
    @Query({ schema: movementQuery }) query: z.infer<typeof movementQuery>,
  ) {
    return this.service.history(org, id, query);
  }
  @Post(':productId/adjustments')
  @Authorize({ scope: 'organization', permissions: { inventory: ['adjust'] } })
  @HttpCode(200)
  @ApiProblemResponses({ 409: 'Conflicting state' })
  @ApiOkResponse({ standardSchema: movementSchema })
  @SerializeOptions({ schema: movementSchema })
  adjust(
    @Param('organizationId') org: string,
    @Param('productId', ParseUUIDPipe) id: string,
    @Session() session: UserSession,
    @Body({ schema: adjustmentSchema }) body: z.infer<typeof adjustmentSchema>,
  ) {
    return this.service.adjust(org, id, session.user.id, body);
  }
}

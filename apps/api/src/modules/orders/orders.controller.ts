import {
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Query,
  SerializeOptions,
} from '@nestjs/common';
import { ApiOkResponse, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Session, type UserSession } from '@thallesp/nestjs-better-auth';
import type { z } from 'zod';
import { AuthenticatedOnly } from '../../infrastructure/authentication/authenticated-only.decorator.js';
import { Authorize } from '../../infrastructure/authorization/authorize.decorator.js';
import { ApiProblemResponses } from '../../openapi/problem-responses.js';
import {
  adminCheckoutPageSchema,
  adminCheckoutSchema,
  checkoutStatusSchema,
  customerCheckoutPageSchema,
  customerCheckoutSchema,
  merchantStoreOrderPageSchema,
  merchantStoreOrderSchema,
  orderListQuerySchema,
} from './orders.schemas.js';
import { OrdersService } from './orders.service.js';

type OrderQuery = z.infer<typeof orderListQuerySchema>;

@ApiTags('Checkouts')
@ApiProblemResponses({ 400: 'Invalid request', 401: 'Authentication required' })
@AuthenticatedOnly()
@Controller('checkouts')
export class CustomerCheckoutsController {
  constructor(private readonly service: OrdersService) {}

  @Get()
  @ApiQuery({ name: 'cursor', required: false, type: String })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
  })
  @ApiQuery({
    name: 'status',
    required: false,
    enum: checkoutStatusSchema.options,
  })
  @ApiOkResponse({ standardSchema: customerCheckoutPageSchema })
  @SerializeOptions({ schema: customerCheckoutPageSchema })
  list(
    @Session() session: UserSession,
    @Query({ schema: orderListQuerySchema }) query: OrderQuery,
  ) {
    return this.service.listCustomerCheckouts(session.user.id, query);
  }

  @Get(':checkoutId')
  @ApiOkResponse({ standardSchema: customerCheckoutSchema })
  @ApiProblemResponses({ 404: 'Checkout not found' })
  @SerializeOptions({ schema: customerCheckoutSchema })
  read(
    @Session() session: UserSession,
    @Param('checkoutId', ParseUUIDPipe) checkoutId: string,
  ) {
    return this.service.readCustomerCheckout(session.user.id, checkoutId);
  }
}

@ApiTags('Merchant orders')
@ApiProblemResponses({
  400: 'Invalid request',
  401: 'Authentication required',
  403: 'Access denied',
})
@Controller('organizations/:organizationId/orders')
export class MerchantOrdersController {
  constructor(private readonly service: OrdersService) {}

  @Get()
  @Authorize({ scope: 'organization', permissions: { order: ['read'] } })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
  })
  @ApiQuery({
    name: 'status',
    required: false,
    enum: checkoutStatusSchema.options,
  })
  @ApiOkResponse({ standardSchema: merchantStoreOrderPageSchema })
  @SerializeOptions({ schema: merchantStoreOrderPageSchema })
  list(
    @Param('organizationId') organizationId: string,
    @Query({ schema: orderListQuerySchema }) query: OrderQuery,
  ) {
    return this.service.listMerchantOrders(organizationId, query);
  }

  @Get(':orderId')
  @Authorize({ scope: 'organization', permissions: { order: ['read'] } })
  @ApiOkResponse({ standardSchema: merchantStoreOrderSchema })
  @ApiProblemResponses({ 404: 'Order not found' })
  @SerializeOptions({ schema: merchantStoreOrderSchema })
  read(
    @Param('organizationId') organizationId: string,
    @Param('orderId', ParseUUIDPipe) orderId: string,
  ) {
    return this.service.readMerchantOrder(organizationId, orderId);
  }
}

@ApiTags('Checkout administration')
@ApiProblemResponses({
  400: 'Invalid request',
  401: 'Authentication required',
  403: 'Access denied',
})
@Controller('admin/checkouts')
export class AdminCheckoutsController {
  constructor(private readonly service: OrdersService) {}

  @Get()
  @Authorize({ scope: 'platform', permissions: { checkout: ['list'] } })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
  })
  @ApiQuery({
    name: 'status',
    required: false,
    enum: checkoutStatusSchema.options,
  })
  @ApiOkResponse({ standardSchema: adminCheckoutPageSchema })
  @SerializeOptions({ schema: adminCheckoutPageSchema })
  list(@Query({ schema: orderListQuerySchema }) query: OrderQuery) {
    return this.service.listAdminCheckouts(query);
  }

  @Get(':checkoutId')
  @Authorize({ scope: 'platform', permissions: { checkout: ['read'] } })
  @ApiOkResponse({ standardSchema: adminCheckoutSchema })
  @ApiProblemResponses({ 404: 'Checkout not found' })
  @SerializeOptions({ schema: adminCheckoutSchema })
  read(@Param('checkoutId', ParseUUIDPipe) checkoutId: string) {
    return this.service.readAdminCheckout(checkoutId);
  }
}

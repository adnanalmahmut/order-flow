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
  adminPaymentPageSchema,
  adminPaymentSchema,
  customerPaymentSchema,
  paymentApplicationStatusSchema,
  paymentCollectionStatusSchema,
  paymentListQuerySchema,
} from './payments.schemas.js';
import { PaymentsService } from './payments.service.js';

type PaymentQuery = z.infer<typeof paymentListQuerySchema>;

@ApiTags('Payments')
@ApiProblemResponses({ 400: 'Invalid request', 401: 'Authentication required' })
@AuthenticatedOnly()
@Controller('checkouts')
export class CustomerPaymentsController {
  constructor(private readonly service: PaymentsService) {}

  @Get(':checkoutId/payment')
  @ApiOkResponse({ standardSchema: customerPaymentSchema })
  @ApiProblemResponses({ 404: 'Payment not found' })
  @SerializeOptions({ schema: customerPaymentSchema })
  readForCheckout(
    @Session() session: UserSession,
    @Param('checkoutId', ParseUUIDPipe) checkoutId: string,
  ) {
    return this.service.readCustomerPaymentByCheckout(
      session.user.id,
      checkoutId,
    );
  }
}

@ApiTags('Payment administration')
@ApiProblemResponses({
  400: 'Invalid request',
  401: 'Authentication required',
  403: 'Access denied',
})
@Controller('admin/payments')
export class AdminPaymentsController {
  constructor(private readonly service: PaymentsService) {}

  @Get()
  @Authorize({ scope: 'platform', permissions: { payment: ['list'] } })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
  })
  @ApiQuery({
    name: 'collectionStatus',
    required: false,
    enum: paymentCollectionStatusSchema.options,
  })
  @ApiQuery({
    name: 'applicationStatus',
    required: false,
    enum: paymentApplicationStatusSchema.options,
  })
  @ApiQuery({
    name: 'reviewRequired',
    required: false,
    type: Boolean,
  })
  @ApiOkResponse({ standardSchema: adminPaymentPageSchema })
  @SerializeOptions({ schema: adminPaymentPageSchema })
  list(@Query({ schema: paymentListQuerySchema }) query: PaymentQuery) {
    return this.service.listAdminPayments(query);
  }

  @Get(':paymentId')
  @Authorize({ scope: 'platform', permissions: { payment: ['read'] } })
  @ApiOkResponse({ standardSchema: adminPaymentSchema })
  @ApiProblemResponses({ 404: 'Payment not found' })
  @SerializeOptions({ schema: adminPaymentSchema })
  read(@Param('paymentId', ParseUUIDPipe) paymentId: string) {
    return this.service.readAdminPaymentById(paymentId);
  }
}

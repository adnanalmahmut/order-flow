import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  Res,
  SerializeOptions,
} from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiOkResponse,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { Session, type UserSession } from '@thallesp/nestjs-better-auth';
import type { Request, Response } from 'express';
import type { z } from 'zod';
import { getRequestId } from '../../common/http/request-id.js';
import { AuthenticatedOnly } from '../../infrastructure/authentication/authenticated-only.decorator.js';
import { Authorize } from '../../infrastructure/authorization/authorize.decorator.js';
import { ApiProblemResponses } from '../../openapi/problem-responses.js';
import {
  adminPaymentPageSchema,
  adminPaymentSchema,
  adminReconcileResponseSchema,
  customerPaymentSchema,
  initiatePaymentBodySchema,
  paymentApplicationStatusSchema,
  paymentCollectionStatusSchema,
  paymentListQuerySchema,
  paymentSessionResponseSchema,
  reconcilePaymentBodySchema,
} from './payments.schemas.js';
import { PaymentsService } from './payments.service.js';

type PaymentQuery = z.infer<typeof paymentListQuerySchema>;

@ApiTags('Payments')
@ApiProblemResponses({ 400: 'Invalid request', 401: 'Authentication required' })
@AuthenticatedOnly()
@Controller('checkouts')
export class CustomerPaymentsController {
  constructor(private readonly service: PaymentsService) {}

  @Post(':checkoutId/payment')
  @ApiOkResponse({ standardSchema: paymentSessionResponseSchema })
  @ApiAcceptedResponse({ standardSchema: paymentSessionResponseSchema })
  @ApiProblemResponses({
    403: 'Customer ineligible',
    404: 'Payment or checkout not found',
    409: 'Checkout not payable or payment conflict',
    422: 'Unsupported payment amount',
    503: 'Payment provider unavailable',
  })
  @SerializeOptions({ schema: paymentSessionResponseSchema })
  async initiate(
    @Session() session: UserSession,
    @Param('checkoutId', ParseUUIDPipe) checkoutId: string,
    @Body({ schema: initiatePaymentBodySchema }) _body: unknown,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.service.initiatePayment(
      session.user.id,
      checkoutId,
      getRequestId(req),
    );
    res.setHeader('Cache-Control', 'no-store');
    res.status(result.statusCode);
    return result.body;
  }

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

  @Post(':paymentId/reconcile')
  @HttpCode(202)
  @Authorize({ scope: 'platform', permissions: { payment: ['reconcile'] } })
  @ApiAcceptedResponse({ standardSchema: adminReconcileResponseSchema })
  @ApiProblemResponses({ 404: 'Payment not found' })
  @SerializeOptions({ schema: adminReconcileResponseSchema })
  reconcile(
    @Session() session: UserSession,
    @Param('paymentId', ParseUUIDPipe) paymentId: string,
    @Body({ schema: reconcilePaymentBodySchema }) _body: unknown,
    @Req() req: Request,
  ) {
    return this.service.requestAdminReconciliation(
      paymentId,
      session.user.id,
      getRequestId(req),
    );
  }
}

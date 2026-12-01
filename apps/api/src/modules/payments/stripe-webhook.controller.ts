import {
  Controller,
  Headers,
  HttpCode,
  Post,
  type RawBodyRequest,
  Req,
  SerializeOptions,
  VERSION_NEUTRAL,
} from '@nestjs/common';
import { ApiHeader, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { AllowAnonymous } from '@thallesp/nestjs-better-auth';
import type { Request } from 'express';
import { getRequestId } from '../../common/http/request-id.js';
import { ApiProblemResponses } from '../../openapi/problem-responses.js';
import { PaymentsException } from './payments.exception.js';
import { stripeWebhookAckSchema } from './payments.schemas.js';
import { PaymentsService } from './payments.service.js';

@ApiTags('Webhooks')
@AllowAnonymous()
@SkipThrottle()
@Controller({ path: 'webhooks/stripe', version: VERSION_NEUTRAL })
export class StripeWebhookController {
  constructor(private readonly service: PaymentsService) {}

  @Post()
  @HttpCode(200)
  @ApiHeader({
    name: 'stripe-signature',
    required: true,
    description: 'HMAC-SHA256 webhook signature header sent by Stripe.',
  })
  @ApiOkResponse({ standardSchema: stripeWebhookAckSchema })
  @ApiProblemResponses({
    400: 'Invalid webhook signature or payload',
    409: 'Conflicting webhook environment or account',
    503: 'Stripe webhooks unavailable',
  })
  @SerializeOptions({ schema: stripeWebhookAckSchema })
  receiveStripeWebhook(
    @Req() req: RawBodyRequest<Request>,
    @Headers('stripe-signature') signature: string | undefined,
  ) {
    if (!Buffer.isBuffer(req.rawBody) || !signature?.trim()) {
      throw new PaymentsException('PAYMENT_WEBHOOK_SIGNATURE_INVALID');
    }

    return this.service.handleStripeWebhook(
      req.rawBody,
      signature,
      getRequestId(req),
    );
  }
}

import {
  Body,
  Controller,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  SerializeOptions,
} from '@nestjs/common';
import {
  ApiCreatedResponse,
  ApiHeader,
  ApiOkResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Session, type UserSession } from '@thallesp/nestjs-better-auth';
import type { Request } from 'express';
import type { z } from 'zod';
import { getRequestId } from '../../common/http/request-id.js';
import { ValidationException } from '../../common/validation/validation.exception.js';
import { AuthenticatedOnly } from '../../infrastructure/authentication/authenticated-only.decorator.js';
import { ApiProblemResponses } from '../../openapi/problem-responses.js';
import {
  checkoutQuoteResponseSchema,
  checkoutResponseSchema,
  createCheckoutBodySchema,
  emptyCheckoutActionBodySchema,
  idempotencyKeyHeaderSchema,
} from './checkout.schemas.js';
import { CheckoutService } from './checkout.service.js';

@ApiTags('Checkout')
@ApiProblemResponses({
  400: 'Invalid request',
  401: 'Authentication required',
  403: 'Account ineligible',
})
@AuthenticatedOnly()
@Controller('checkout')
export class CheckoutQuoteController {
  constructor(private readonly service: CheckoutService) {}

  @Post('quote')
  @HttpCode(200)
  @ApiOkResponse({ standardSchema: checkoutQuoteResponseSchema })
  @SerializeOptions({ schema: checkoutQuoteResponseSchema })
  quote(
    @Session() session: UserSession,
    @Body({ schema: emptyCheckoutActionBodySchema }) _body: unknown,
  ) {
    return this.service.quote(session.user.id);
  }
}

@ApiTags('Checkouts')
@ApiProblemResponses({
  400: 'Invalid request',
  401: 'Authentication required',
})
@AuthenticatedOnly()
@Controller('checkouts')
export class CheckoutActionsController {
  constructor(private readonly service: CheckoutService) {}

  @Post()
  @HttpCode(201)
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    description: 'Client-generated UUID identifying this checkout attempt.',
    schema: { type: 'string', format: 'uuid' },
  })
  @ApiCreatedResponse({ standardSchema: checkoutResponseSchema })
  @ApiProblemResponses({
    403: 'Account ineligible',
    409: 'Cart empty, quote changed, insufficient stock, unavailable item, or idempotency conflict',
  })
  @SerializeOptions({ schema: checkoutResponseSchema })
  create(
    @Session() session: UserSession,
    @Headers('idempotency-key') rawIdempotencyKey: string | undefined,
    @Body({ schema: createCheckoutBodySchema })
    body: z.infer<typeof createCheckoutBodySchema>,
    @Req() request: Request,
  ) {
    const parsedKey = idempotencyKeyHeaderSchema.safeParse(rawIdempotencyKey);
    if (!parsedKey.success) {
      throw new ValidationException([
        {
          path: 'Idempotency-Key',
          code: 'invalid_uuid',
          message: 'Idempotency-Key header must be a valid UUID',
        },
      ]);
    }

    return this.service.create(
      session.user.id,
      parsedKey.data,
      body.quoteToken,
      getRequestId(request),
    );
  }

  @Post(':checkoutId/cancel')
  @HttpCode(200)
  @ApiOkResponse({ standardSchema: checkoutResponseSchema })
  @ApiProblemResponses({
    404: 'Checkout not found',
    409: 'Checkout expired or in an invalid state for cancellation',
  })
  @SerializeOptions({ schema: checkoutResponseSchema })
  cancel(
    @Session() session: UserSession,
    @Param('checkoutId', ParseUUIDPipe) checkoutId: string,
    @Body({ schema: emptyCheckoutActionBodySchema }) _body: unknown,
    @Req() request: Request,
  ) {
    return this.service.cancel(
      session.user.id,
      checkoutId,
      getRequestId(request),
    );
  }
}

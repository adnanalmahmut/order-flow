import {
  Controller,
  Get,
  Put,
  Delete,
  Body,
  Param,
  ParseUUIDPipe,
  SerializeOptions,
} from '@nestjs/common';
import { ApiTags, ApiOkResponse } from '@nestjs/swagger';
import { Session, type UserSession } from '@thallesp/nestjs-better-auth';
import type { z } from 'zod';
import { AuthenticatedOnly } from '../../infrastructure/authentication/authenticated-only.decorator.js';
import { ApiProblemResponses } from '../../openapi/problem-responses.js';
import {
  cartResponseSchema,
  quantitySchema,
  emptyCartBody,
} from './cart.schemas.js';
import { CartService } from './cart.service.js';
@AuthenticatedOnly()
@ApiTags('Cart')
@ApiProblemResponses({ 400: 'Invalid request', 401: 'Authentication required' })
@Controller('cart')
export class CartController {
  constructor(private readonly service: CartService) {}
  @Get()
  @ApiOkResponse({ standardSchema: cartResponseSchema })
  @SerializeOptions({ schema: cartResponseSchema })
  read(@Session() session: UserSession) {
    return this.service.read(session.user.id);
  }
  @Put('items/:productId')
  @ApiOkResponse({ standardSchema: cartResponseSchema })
  @ApiProblemResponses({
    404: 'Product not found',
    409: 'Product unavailable or cart limit reached',
  })
  @SerializeOptions({ schema: cartResponseSchema })
  put(
    @Session() session: UserSession,
    @Param('productId', ParseUUIDPipe) id: string,
    @Body({ schema: quantitySchema }) body: z.infer<typeof quantitySchema>,
  ) {
    return this.service.put(session.user.id, id, body.quantity);
  }
  @Delete('items/:productId')
  @ApiOkResponse({ standardSchema: cartResponseSchema })
  @SerializeOptions({ schema: cartResponseSchema })
  remove(
    @Session() session: UserSession,
    @Param('productId', ParseUUIDPipe) id: string,
    @Body({ schema: emptyCartBody }) _body: unknown,
  ) {
    return this.service.remove(session.user.id, id);
  }
  @Delete('items')
  @ApiOkResponse({ standardSchema: cartResponseSchema })
  @SerializeOptions({ schema: cartResponseSchema })
  clear(
    @Session() session: UserSession,
    @Body({ schema: emptyCartBody }) _body: unknown,
  ) {
    return this.service.remove(session.user.id);
  }
}

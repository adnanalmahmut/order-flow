import { HttpException } from '@nestjs/common';

import type {
  ApiExceptionLogContext,
  ApiExceptionPayload,
} from './api-error.js';

export abstract class ApiException<
  TPayload extends ApiExceptionPayload = ApiExceptionPayload,
> extends HttpException {
  protected constructor(
    payload: TPayload,
    public readonly logContext?: ApiExceptionLogContext,
  ) {
    super(payload, payload.statusCode);
  }
}

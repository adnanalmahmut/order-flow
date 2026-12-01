import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { trace } from '@opentelemetry/api';
import type { Request, Response } from 'express';
import { PinoLogger } from 'nestjs-pino';

import type { ApiErrorResponse } from '../exceptions/api-error.js';
import { ApiException } from '../exceptions/api.exception.js';
import { getRequestId } from '../http/request-id.js';

interface HttpAdapterError extends Error {
  status?: number;
  statusCode?: number;
}

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  constructor(private readonly logger: PinoLogger) {
    this.logger.setContext(AllExceptionsFilter.name);
  }

  catch(exception: unknown, host: ArgumentsHost): void {
    const context = host.switchToHttp();
    const request = context.getRequest<Request>();
    const response = context.getResponse<Response>();
    const requestId = getRequestId(request);

    if (response.headersSent) {
      this.logException(exception, requestId, request);
      return;
    }

    const status = getExceptionStatus(exception);
    const isServerError = status >= 500;

    const rawResponse =
      exception instanceof HttpException ? exception.getResponse() : undefined;

    const payload = isObject(rawResponse) ? rawResponse : undefined;

    // Only expose recognized application codes for 4xx.
    const candidateCode = payload?.code;

    const applicationCode =
      !isServerError &&
      typeof candidateCode === 'string' &&
      /^[A-Z][A-Z0-9_]*$/.test(candidateCode)
        ? candidateCode
        : undefined;

    const code = applicationCode ?? getHttpErrorCode(status);

    const body: ApiErrorResponse = {
      type: applicationCode
        ? getProblemType(applicationCode, request)
        : 'about:blank',

      title: applicationCode
        ? formatProblemTitle(applicationCode)
        : getHttpErrorName(status),

      status,

      detail: isServerError
        ? 'Internal server error'
        : exception instanceof HttpException
          ? getHttpExceptionMessage(rawResponse, exception)
          : getHttpErrorName(status),

      instance: request.originalUrl || request.url,

      code,
      requestId,
    };

    // Keeps expected business rejections (4xx with a registered problem code)
    // distinguishable from unexpected system failures in traces.
    trace.getActiveSpan()?.setAttributes({
      'orderflow.http.problem_code': code,
      'orderflow.http.failure_class': isServerError
        ? 'system'
        : applicationCode
          ? 'business'
          : 'client',
    });

    if (applicationCode && Array.isArray(payload?.errors)) {
      body.errors = payload.errors;
    }

    if (isServerError) {
      this.logException(exception, requestId, request);
    }

    response.setHeader('X-Request-ID', requestId);

    response.status(status).type('application/problem+json').json(body);
  }

  private logException(
    exception: unknown,
    requestId: string,
    request: Request,
  ): void {
    if (exception instanceof ApiException && exception.logContext) {
      const { event, code, reason, message } = exception.logContext;
      this.logger.error(
        {
          event,
          code,
          reason,
          requestId,
          method: request.method,
          route:
            typeof request.route?.path === 'string'
              ? request.route.path
              : undefined,
          err: exception,
        },
        message,
      );
      return;
    }

    this.logger.error(
      {
        err:
          exception instanceof Error && 'query' in exception
            ? new Error('Database operation failed')
            : exception instanceof Error
              ? exception
              : new Error(String(exception)),
        requestId,
        method: request.method,
        path: request.path,
      },
      'Unhandled HTTP exception',
    );
  }
}

function getExceptionStatus(exception: unknown): number {
  if (exception instanceof HttpException) {
    return exception.getStatus();
  }

  if (isHttpAdapterError(exception)) {
    return (
      exception.statusCode ??
      exception.status ??
      HttpStatus.INTERNAL_SERVER_ERROR
    );
  }

  return HttpStatus.INTERNAL_SERVER_ERROR;
}

function getHttpExceptionMessage(
  response: string | object | undefined,
  exception: HttpException,
): string {
  if (typeof response === 'string') {
    return response;
  }

  if (isObject(response)) {
    if (typeof response.message === 'string') {
      return response.message;
    }

    if (Array.isArray(response.message)) {
      const messages = response.message.filter(
        (item): item is string => typeof item === 'string',
      );

      if (messages.length > 0) {
        return messages.join(', ');
      }
    }
  }

  return exception.message;
}

function getProblemType(code: string, request: Request): string {
  const slug = code.toLowerCase().replace(/_/g, '-');
  const configuredUrl = process.env.APP_URL;

  const baseUrl =
    configuredUrl && configuredUrl.trim() !== ''
      ? configuredUrl.replace(/\/$/, '')
      : `${request.protocol}://${request.get('host')}`;

  return `${baseUrl}/api/v1/problems/${slug}`;
}

function formatProblemTitle(code: string): string {
  return code
    .toLowerCase()
    .split('_')
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

function getHttpErrorCode(status: number): string {
  const code = HttpStatus[status];

  return typeof code === 'string' ? code : 'HTTP_ERROR';
}

function getHttpErrorName(status: number): string {
  return formatProblemTitle(getHttpErrorCode(status));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isHttpAdapterError(exception: unknown): exception is HttpAdapterError {
  if (!(exception instanceof Error)) {
    return false;
  }

  const error = exception as HttpAdapterError;
  const status = error.statusCode ?? error.status;

  return (
    typeof status === 'number' &&
    Number.isInteger(status) &&
    status >= 400 &&
    status <= 599
  );
}

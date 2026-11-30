import { type INestApplication, type Type } from '@nestjs/common';
import { METHOD_METADATA } from '@nestjs/common/constants.js';
import { MetadataScanner, ModulesContainer, Reflector } from '@nestjs/core';
import {
  DocumentBuilder,
  SwaggerModule,
  type OpenAPIObject,
} from '@nestjs/swagger';
import { AuthService } from '@thallesp/nestjs-better-auth';
import { getCookies } from 'better-auth/cookies';
import { z } from 'zod';

import { ProblemDetailsSchema } from '../common/exceptions/problem-details.schema.js';
import type { AppAuth } from '../infrastructure/authentication/auth.factory.js';
import {
  ALLOW_ANONYMOUS_METADATA_KEY,
  AUTHORIZATION_POLICY_KEY,
} from '../infrastructure/authorization/authorization.constants.js';
import type { AuthorizationPolicy } from '../infrastructure/authorization/authorization.types.js';
import {
  ProblemDirectoryResponseSchema,
  ProblemDocSchema,
} from '../modules/problems/problem-registry.js';
import {
  PROBLEM_DETAILS_SCHEMA_NAME,
  PROBLEM_JSON_MEDIA_TYPE,
  problemResponse,
} from './problem-responses.js';

/**
 * Fixed contract metadata so the exported specification is identical
 * across environments regardless of APP_NAME.
 */
export const OPENAPI_INFO = {
  title: 'OrderFlow API',
  description: 'Public HTTP contract of the OrderFlow API.',
  version: '1.0.0',
} as const;

const THROTTLER_SKIP_DEFAULT = 'THROTTLER:SKIPdefault';
const SWAGGER_API_OPERATION_METADATA = 'swagger/apiOperation';
const COOKIE_SECURITY_SCHEME = 'cookie';

const STANDALONE_SCHEMAS: readonly z.ZodType[] = [
  ProblemDetailsSchema,
  ProblemDocSchema,
  ProblemDirectoryResponseSchema,
];

interface OperationTarget {
  controllerClass: Type<unknown>;
  handler: (...args: unknown[]) => unknown;
}

/**
 * Single source of truth for the business OpenAPI 3.0 document.
 * Shared by Scalar UI (`/docs`) and static export (`export-openapi.ts`).
 */
export async function createOpenApiDocument(
  app: INestApplication,
): Promise<OpenAPIObject> {
  const auth = app.get<AuthService<AppAuth>>(AuthService).instance;
  const sessionCookieName = getCookies(auth.options).sessionToken.name;
  const config = new DocumentBuilder()
    .setTitle(OPENAPI_INFO.title)
    .setDescription(OPENAPI_INFO.description)
    .setVersion(OPENAPI_INFO.version)
    .addCookieAuth(sessionCookieName)
    .addGlobalResponse(
      problemResponse(429, 'Rate limit exceeded'),
      problemResponse(500, 'Unexpected server error'),
    )
    .build();

  const controllerMethods = collectControllerMethods(app);
  const operationTargets = new Map<string, OperationTarget>();

  const document = SwaggerModule.createDocument(app, config, {
    operationIdFactory: (controllerKey, methodKey, version) => {
      const defaultId = buildDefaultOperationId(
        controllerKey,
        methodKey,
        version,
      );
      const target = controllerMethods.get(`${controllerKey}::${methodKey}`);
      if (target) {
        const operationMeta = Reflect.getMetadata(
          SWAGGER_API_OPERATION_METADATA,
          target.handler,
        ) as { operationId?: string } | undefined;
        operationTargets.set(operationMeta?.operationId ?? defaultId, target);
      }
      return defaultId;
    },
  });

  applyEffectiveRouteMetadata(document, operationTargets);
  registerStandaloneSchemas(document, STANDALONE_SCHEMAS);

  return document;
}

function buildDefaultOperationId(
  controllerKey: string,
  methodKey: string,
  version?: string,
): string {
  if (version) {
    return controllerKey
      ? `${controllerKey}_${methodKey}_${version}`
      : `${methodKey}_${version}`;
  }
  return controllerKey ? `${controllerKey}_${methodKey}` : methodKey;
}

function collectControllerMethods(
  app: INestApplication,
): Map<string, OperationTarget> {
  const container = app.get(ModulesContainer);
  const scanner = new MetadataScanner();
  const methods = new Map<string, OperationTarget>();

  for (const moduleRef of container.values()) {
    for (const wrapper of moduleRef.controllers.values()) {
      const instance = wrapper.instance as object | null | undefined;
      const controllerClass = wrapper.metatype as Type<unknown> | undefined;
      if (!instance || !controllerClass) {
        continue;
      }

      const prototype = Object.getPrototypeOf(instance) as Record<
        string,
        (...args: unknown[]) => unknown
      >;
      const controllerKey = instance.constructor?.name ?? controllerClass.name;

      for (const methodKey of scanner.getAllMethodNames(prototype)) {
        const handler = prototype[methodKey];
        if (
          typeof handler !== 'function' ||
          Reflect.getMetadata(METHOD_METADATA, handler) === undefined
        ) {
          continue;
        }
        methods.set(`${controllerKey}::${methodKey}`, {
          controllerClass,
          handler,
        });
      }
    }
  }

  return methods;
}

function applyEffectiveRouteMetadata(
  document: OpenAPIObject,
  operationTargets: ReadonlyMap<string, OperationTarget>,
): void {
  const reflector = new Reflector();

  for (const pathItem of Object.values(document.paths ?? {})) {
    if (!pathItem || typeof pathItem !== 'object') {
      continue;
    }

    for (const operation of Object.values(pathItem)) {
      if (
        !operation ||
        typeof operation !== 'object' ||
        !('operationId' in operation) ||
        typeof operation.operationId !== 'string'
      ) {
        continue;
      }

      const target = operationTargets.get(operation.operationId);
      if (!target) {
        continue;
      }

      const targets = [target.handler, target.controllerClass];
      const skipThrottle = reflector.getAllAndOverride<boolean>(
        THROTTLER_SKIP_DEFAULT,
        targets,
      );
      if (skipThrottle && operation.responses) {
        delete operation.responses['429'];
      }

      const isPublic = reflector.getAllAndOverride<boolean>(
        ALLOW_ANONYMOUS_METADATA_KEY,
        targets,
      );
      if (isPublic) {
        continue;
      }

      const policy = reflector.getAllAndOverride<
        AuthorizationPolicy | undefined
      >(AUTHORIZATION_POLICY_KEY, targets);
      const isAuthenticatedOnly = reflector.getAllAndOverride<boolean>(
        'AUTHENTICATED_ONLY',
        targets,
      );

      if (policy !== undefined) {
        attachCookieSecurity(operation);
        (operation as Record<string, unknown>)['x-authorization'] =
          structuredClone(policy);
        operation.responses ??= {};
        if (policy.scope === 'organization') {
          ensureProblemResponse(
            operation.responses,
            '400',
            'Missing or invalid organization scope',
          );
        }
        ensureProblemResponse(
          operation.responses,
          '401',
          'Authentication required',
        );
        ensureProblemResponse(operation.responses, '403', 'Forbidden');
      } else if (isAuthenticatedOnly) {
        attachCookieSecurity(operation);
        operation.responses ??= {};
        ensureProblemResponse(
          operation.responses,
          '401',
          'Authentication required',
        );
      }
    }
  }
}

function attachCookieSecurity(operation: {
  security?: Array<Record<string, string[]>>;
}): void {
  operation.security ??= [];
  const hasCookie = operation.security.some((entry) =>
    Object.hasOwn(entry, COOKIE_SECURITY_SCHEME),
  );
  if (!hasCookie) {
    operation.security.push({ [COOKIE_SECURITY_SCHEME]: [] });
  }
}

function ensureProblemResponse(
  responses: Record<string, unknown>,
  status: string,
  description: string,
): void {
  if (responses[status] !== undefined) {
    return;
  }
  responses[status] = {
    description,
    content: {
      [PROBLEM_JSON_MEDIA_TYPE]: {
        schema: {
          $ref: `#/components/schemas/${PROBLEM_DETAILS_SCHEMA_NAME}`,
        },
      },
    },
  };
}

type OpenApiSchemaEntry = NonNullable<
  NonNullable<OpenAPIObject['components']>['schemas']
>[string];

function registerStandaloneSchemas(
  document: OpenAPIObject,
  schemas: readonly z.ZodType[],
): void {
  document.components ??= {};
  document.components.schemas ??= {};

  for (const schema of schemas) {
    const jsonSchema = z.toJSONSchema(schema, {
      target: 'openapi-3.0',
      io: 'output',
    }) as { definitions?: Record<string, OpenApiSchemaEntry> };

    for (const [name, definition] of Object.entries(
      jsonSchema.definitions ?? {},
    )) {
      document.components.schemas[name] = rewriteRefs(definition);
    }
  }
}

function rewriteRefs<T>(definition: T): T {
  return JSON.parse(
    JSON.stringify(definition).replaceAll(
      '#/definitions/',
      '#/components/schemas/',
    ),
  ) as T;
}

/** Preserves Better Auth's native OpenAPI 3.1.1 contract; failures propagate. */
export function createBetterAuthOpenApiDocument(app: INestApplication) {
  return app.get<AuthService<AppAuth>>(AuthService).api.generateOpenAPISchema();
}

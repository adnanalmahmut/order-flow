import type { INestApplication } from '@nestjs/common';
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
import { problemResponse } from './problem-responses.js';

/**
 * Fixed contract metadata so the exported specification is identical
 * across environments regardless of APP_NAME.
 */
export const OPENAPI_INFO = {
  title: 'OrderFlow API',
  description: 'Public HTTP contract of the OrderFlow API.',
  version: '1.0.0',
} as const;

const STANDALONE_SCHEMAS: readonly z.ZodType[] = [ProblemDetailsSchema];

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

  const document = SwaggerModule.createDocument(app, config);

  registerStandaloneSchemas(document, STANDALONE_SCHEMAS);

  return document;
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

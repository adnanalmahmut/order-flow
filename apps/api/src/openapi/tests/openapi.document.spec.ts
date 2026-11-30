import { Body, Controller, Get, Post, SerializeOptions } from '@nestjs/common';
import { ApiOkResponse, ApiOperation } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import { SkipThrottle } from '@nestjs/throttler';
import { AllowAnonymous, AuthService } from '@thallesp/nestjs-better-auth';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { AuthenticatedOnly } from '../../infrastructure/authentication/authenticated-only.decorator.js';
import { AuthorizationService } from '../../infrastructure/authorization/authorization.service.js';
import { Authorize } from '../../infrastructure/authorization/authorize.decorator.js';
import {
  OPENAPI_INFO,
  createBetterAuthOpenApiDocument,
  createOpenApiDocument,
} from '../openapi.document.js';

const CreateItemSchema = z
  .object({
    sku: z.string().min(1),
    quantity: z.number().int().positive(),
  })
  .meta({ id: 'CreateItemDto' });

const ItemResponseSchema = z
  .object({
    id: z.string(),
    sku: z.string(),
  })
  .meta({ id: 'ItemResponseDto' });

@Controller('business')
class BusinessController {
  @AllowAnonymous()
  @Get()
  @ApiOperation({ summary: 'List items' })
  @ApiOkResponse({ standardSchema: ItemResponseSchema, isArray: true })
  @SerializeOptions({ schema: ItemResponseSchema })
  list() {
    return [];
  }

  @AuthenticatedOnly()
  @Post('session-only')
  sessionOnly(
    @Body({ schema: CreateItemSchema }) _body: z.infer<typeof CreateItemSchema>,
  ) {
    return { ok: true };
  }

  @Authorize({ scope: 'platform', permissions: { user: ['list'] } })
  @Get('platform-admin')
  platformAdmin() {
    return { ok: true };
  }

  @Authorize({
    scope: 'organization',
    permissions: { organization: ['update'] },
  })
  @Post('organizations/:organizationId')
  updateOrganization() {
    return { ok: true };
  }

  @SkipThrottle()
  @AllowAnonymous()
  @Get('unthrottled')
  unthrottled() {
    return { ok: true };
  }
}

@Authorize({
  scope: 'organization',
  permissions: { member: ['read'] },
})
@SkipThrottle()
@Controller('scoped-tenants/:organizationId')
class ScopedTenantController {
  @Get('members')
  listMembers() {
    return [];
  }

  @Authorize({ scope: 'platform', permissions: { user: ['list'] } })
  @SkipThrottle({ default: false })
  @Get('platform-override')
  platformOverride() {
    return [];
  }
}

describe('OpenAPI Document Builder', () => {
  it('keeps auth operations and models out of the business contract while registering ProblemDetails', async () => {
    const generateOpenAPISchema = vi.fn().mockResolvedValue({
      openapi: '3.1.1',
      paths: { '/sign-in/email': { post: { responses: {} } } },
      components: { schemas: { AuthOnly: { type: ['string', 'null'] } } },
    });

    const moduleRef = await Test.createTestingModule({
      controllers: [BusinessController, ScopedTenantController],
      providers: [
        {
          provide: AuthorizationService,
          useValue: {},
        },
        {
          provide: AuthService,
          useValue: {
            api: { generateOpenAPISchema },
            instance: {
              options: {
                baseURL: 'https://api.example.test',
                advanced: {
                  useSecureCookies: false,
                  defaultCookieAttributes: { secure: true },
                  cookies: {
                    session_token: { name: '__Host-custom_session_token' },
                  },
                },
              },
            },
          },
        },
      ],
    }).compile();

    const app = moduleRef.createNestApplication();
    try {
      const document = await createOpenApiDocument(app);

      expect(document.info).toMatchObject(OPENAPI_INFO);
      expect(Object.keys(document.paths)).toEqual([
        '/business',
        '/business/session-only',
        '/business/platform-admin',
        '/business/organizations/{organizationId}',
        '/business/unthrottled',
        '/scoped-tenants/{organizationId}/members',
        '/scoped-tenants/{organizationId}/platform-override',
      ]);
      expect(document.components?.schemas).not.toHaveProperty('AuthOnly');
      expect(document.components?.schemas).toHaveProperty('ProblemDetails');
      expect(document.components?.schemas).toHaveProperty(
        'ValidationFieldError',
      );
      expect(document.components?.schemas).toHaveProperty('CreateItemDto');
      expect(document.components?.schemas).toHaveProperty('ItemResponseDto');
      expect(document.components?.securitySchemes?.cookie).toMatchObject({
        type: 'apiKey',
        in: 'cookie',
        name: '__Host-custom_session_token',
      });

      const sessionOp = document.paths['/business/session-only']?.post;
      expect(sessionOp?.security).toEqual([{ cookie: [] }]);
      expect(sessionOp?.responses).toHaveProperty('401');

      const platformOp = document.paths['/business/platform-admin']?.get as
        | (Record<string, unknown> & {
            security?: unknown;
            responses?: Record<string, unknown>;
          })
        | undefined;
      expect(platformOp?.security).toEqual([{ cookie: [] }]);
      expect(platformOp?.responses).toHaveProperty('401');
      expect(platformOp?.responses).toHaveProperty('403');
      expect(platformOp?.['x-authorization']).toEqual({
        scope: 'platform',
        permissions: { user: ['list'] },
      });

      const orgOp = document.paths['/business/organizations/{organizationId}']
        ?.post as
        | (Record<string, unknown> & {
            security?: unknown;
            responses?: Record<string, unknown>;
          })
        | undefined;
      expect(orgOp?.security).toEqual([{ cookie: [] }]);
      expect(orgOp?.responses).toHaveProperty('400');
      expect(orgOp?.responses).toHaveProperty('401');
      expect(orgOp?.responses).toHaveProperty('403');
      expect(orgOp?.['x-authorization']).toEqual({
        scope: 'organization',
        permissions: { organization: ['update'] },
      });

      const unthrottledOp = document.paths['/business/unthrottled']?.get;
      expect(unthrottledOp?.responses).not.toHaveProperty('429');
      expect(unthrottledOp?.responses).toHaveProperty('500');

      const inheritedOp = document.paths[
        '/scoped-tenants/{organizationId}/members'
      ]?.get as
        | (Record<string, unknown> & {
            security?: unknown;
            responses?: Record<string, unknown>;
          })
        | undefined;
      expect(inheritedOp?.security).toEqual([{ cookie: [] }]);
      expect(inheritedOp?.responses).toHaveProperty('400');
      expect(inheritedOp?.responses).toHaveProperty('401');
      expect(inheritedOp?.responses).toHaveProperty('403');
      expect(inheritedOp?.responses).not.toHaveProperty('429');
      expect(inheritedOp?.['x-authorization']).toEqual({
        scope: 'organization',
        permissions: { member: ['read'] },
      });

      const overriddenOp = document.paths[
        '/scoped-tenants/{organizationId}/platform-override'
      ]?.get as
        | (Record<string, unknown> & {
            security?: unknown;
            responses?: Record<string, unknown>;
          })
        | undefined;
      expect(overriddenOp?.security).toEqual([{ cookie: [] }]);
      expect(overriddenOp?.responses).not.toHaveProperty('400');
      expect(overriddenOp?.responses).toHaveProperty('401');
      expect(overriddenOp?.responses).toHaveProperty('403');
      expect(overriddenOp?.responses).toHaveProperty('429');
      expect(overriddenOp?.['x-authorization']).toEqual({
        scope: 'platform',
        permissions: { user: ['list'] },
      });
    } finally {
      await app.close();
    }
  });

  it('preserves native Better Auth schema unions and propertyNames', async () => {
    const schema = {
      openapi: '3.1.1',
      paths: {},
      components: {
        schemas: {
          Metadata: {
            type: ['object', 'string', 'null'],
            propertyNames: { pattern: '^[a-z]+$' },
          },
        },
      },
    };

    const moduleRef = await Test.createTestingModule({
      providers: [
        {
          provide: AuthService,
          useValue: {
            api: { generateOpenAPISchema: async () => schema },
          },
        },
      ],
    }).compile();

    const app = moduleRef.createNestApplication();
    try {
      expect(await createBetterAuthOpenApiDocument(app)).toEqual(schema);
    } finally {
      await app.close();
    }
  });

  it('propagates Better Auth schema generation errors', async () => {
    const moduleRef = await Test.createTestingModule({
      providers: [
        {
          provide: AuthService,
          useValue: {
            api: {
              generateOpenAPISchema: async () => {
                throw new Error('schema generation failed');
              },
            },
          },
        },
      ],
    }).compile();

    const app = moduleRef.createNestApplication();
    try {
      await expect(createBetterAuthOpenApiDocument(app)).rejects.toThrow(
        'schema generation failed',
      );
    } finally {
      await app.close();
    }
  });
});

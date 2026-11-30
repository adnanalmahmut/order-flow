import 'reflect-metadata';
import { globSync } from 'node:fs';
import { resolve } from 'node:path';
import { applyDecorators, Controller, Get } from '@nestjs/common';
import { METHOD_METADATA } from '@nestjs/common/constants';
import { MetadataScanner } from '@nestjs/core';
import { AllowAnonymous } from '@thallesp/nestjs-better-auth';
import { describe, expect, it } from 'vitest';
import { AuthenticatedOnly } from '../../authentication/authenticated-only.decorator.js';
import {
  ALLOW_ANONYMOUS_METADATA_KEY,
  AUTHORIZATION_POLICY_KEY,
} from '../authorization.constants.js';
import { Authorize } from '../authorize.decorator.js';

const files = globSync('src/**/*.controller.ts');
const scanner = new MetadataScanner();

function auditController(controller: Function) {
  const unclassified: string[] = [];
  const conflicting: string[] = [];
  const prototype = controller.prototype as Record<string, object>;
  for (const name of scanner.getAllMethodNames(prototype)) {
    const handler = prototype[name]!;
    if (Reflect.getMetadata(METHOD_METADATA, handler) === undefined) continue;
    const targets = [handler, controller];
    const isPublic = targets.some(
      (target) =>
        Reflect.getMetadata(ALLOW_ANONYMOUS_METADATA_KEY, target) === true,
    );
    const isProtected = targets.some(
      (target) =>
        Reflect.getMetadata('AUTHENTICATED_ONLY', target) === true ||
        Reflect.getMetadata(AUTHORIZATION_POLICY_KEY, target) !== undefined,
    );
    const route = `${controller.name}.${name}`;
    if (!isPublic && !isProtected) unclassified.push(route);
    if (isPublic && isProtected) conflicting.push(route);
  }
  return { unclassified, conflicting };
}

describe('route access audit', () => {
  it('requires every controller route to declare compatible access classifications', async () => {
    expect(files.length).toBeGreaterThan(0);
    const unclassified: string[] = [];
    const conflicting: string[] = [];
    for (const file of files) {
      const exports: Record<string, unknown> = await import(resolve(file));
      for (const controller of Object.values(exports)) {
        if (typeof controller !== 'function' || !controller.prototype) continue;
        const result = auditController(controller);
        unclassified.push(...result.unclassified);
        conflicting.push(...result.conflicting);
      }
    }
    expect(
      unclassified,
      'Add @AllowAnonymous(), @AuthenticatedOnly() or @Authorize()',
    ).toEqual([]);
    expect(
      conflicting,
      'Do not combine @AllowAnonymous() with @AuthenticatedOnly() or @Authorize()',
    ).toEqual([]);
  });

  it('rejects conflicting public + protected decorators', () => {
    const mixed = applyDecorators(
      AllowAnonymous(),
      Authorize({ scope: 'platform', permissions: { user: ['list'] } }),
    );

    @mixed
    @Controller('reports')
    class ConflictingController {
      @Get()
      report() {}
    }

    expect(auditController(ConflictingController).conflicting).toEqual([
      'ConflictingController.report',
    ]);
  });

  it('allows separate public, authenticated, and authorized methods', () => {
    @Controller('reports')
    class ReportsController {
      @AllowAnonymous()
      @Get('public')
      publicReport() {}

      @AuthenticatedOnly()
      @Get('mine')
      myReport() {}

      @Authorize({ scope: 'platform', permissions: { user: ['list'] } })
      @Get('admin')
      adminReport() {}
    }

    expect(auditController(ReportsController)).toEqual({
      unclassified: [],
      conflicting: [],
    });
  });
});

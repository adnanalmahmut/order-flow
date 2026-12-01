import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  SerializeOptions,
} from '@nestjs/common';
import {
  ApiCreatedResponse,
  ApiOkResponse,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { Session, type UserSession } from '@thallesp/nestjs-better-auth';
import { z } from 'zod';
import { AuthenticatedOnly } from '../../infrastructure/authentication/authenticated-only.decorator.js';
import { Authorize } from '../../infrastructure/authorization/authorize.decorator.js';
import { ApiProblemResponses } from '../../openapi/problem-responses.js';
import {
  applicationSchema,
  applicationPageSchema,
  applicationQuerySchema,
  historyQuerySchema,
  approvalSchema,
  submissionSchema,
  rejectionSchema,
} from './onboarding.schemas.js';
import { OnboardingService } from './onboarding.service.js';

@ApiTags('Merchant applications')
@ApiProblemResponses({
  400: 'Invalid request',
  401: 'Authentication required',
  403: 'Account ineligible',
})
@AuthenticatedOnly()
@Controller('merchant-applications')
export class ApplicantController {
  constructor(private readonly service: OnboardingService) {}
  @Post()
  @ApiCreatedResponse({ standardSchema: applicationSchema })
  @ApiProblemResponses({ 409: 'Existing application' })
  @SerializeOptions({ schema: applicationSchema })
  submit(
    @Session() session: UserSession,
    @Body({ schema: submissionSchema }) body: z.infer<typeof submissionSchema>,
  ) {
    return this.service.submit(session.user.id, body);
  }
  @Get('me/history')
  @ApiQuery({ name: 'cursor', required: false, type: String })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
  })
  @ApiOkResponse({ standardSchema: applicationPageSchema })
  @SerializeOptions({ schema: applicationPageSchema })
  history(
    @Session() session: UserSession,
    @Query({ schema: historyQuerySchema })
    query: z.infer<typeof historyQuerySchema>,
  ) {
    return this.service.list(query, session.user.id);
  }
  @Get('me')
  @ApiOkResponse({ standardSchema: applicationSchema })
  @ApiProblemResponses({ 404: 'No application' })
  @SerializeOptions({ schema: applicationSchema })
  latest(@Session() session: UserSession) {
    return this.service.latest(session.user.id);
  }
}

@ApiTags('Merchant application administration')
@ApiProblemResponses({
  400: 'Invalid request',
  401: 'Authentication required',
  403: 'Access denied',
  404: 'Application not found',
})
@Controller('admin/merchant-applications')
export class ApplicationAdminController {
  constructor(private readonly service: OnboardingService) {}
  @Get()
  @Authorize({
    scope: 'platform',
    permissions: { merchantApplication: ['list'] },
  })
  @ApiQuery({
    name: 'status',
    required: false,
    enum: applicationSchema.shape.status.options,
  })
  @ApiQuery({ name: 'cursor', required: false, type: String })
  @ApiQuery({
    name: 'limit',
    required: false,
    schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
  })
  @ApiOkResponse({ standardSchema: applicationPageSchema })
  @SerializeOptions({ schema: applicationPageSchema })
  list(
    @Query({ schema: applicationQuerySchema })
    query: z.infer<typeof applicationQuerySchema>,
  ) {
    return this.service.list(query);
  }
  @Get(':id')
  @Authorize({
    scope: 'platform',
    permissions: { merchantApplication: ['read'] },
  })
  @ApiOkResponse({ standardSchema: applicationSchema })
  @SerializeOptions({ schema: applicationSchema })
  read(@Param('id', ParseUUIDPipe) id: string) {
    return this.service.read(id);
  }
  @Post(':id/approve')
  @HttpCode(200)
  @Authorize({
    scope: 'platform',
    permissions: { merchantApplication: ['approve'] },
  })
  @ApiOkResponse({ standardSchema: approvalSchema })
  @ApiProblemResponses({ 409: 'Conflicting decision' })
  @SerializeOptions({ schema: approvalSchema })
  approve(
    @Body({ schema: z.strictObject({}).optional() }) _body: unknown,
    @Session() session: UserSession,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.service.review(session.user.id, id);
  }
  @Post(':id/reject')
  @HttpCode(200)
  @Authorize({
    scope: 'platform',
    permissions: { merchantApplication: ['reject'] },
  })
  @ApiOkResponse({ standardSchema: applicationSchema })
  @ApiProblemResponses({ 409: 'Conflicting decision' })
  @SerializeOptions({ schema: applicationSchema })
  reject(
    @Session() session: UserSession,
    @Param('id', ParseUUIDPipe) id: string,
    @Body({ schema: rejectionSchema }) body: z.infer<typeof rejectionSchema>,
  ) {
    return this.service.review(session.user.id, id, body.rejectionReason);
  }
}

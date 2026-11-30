import { Controller, Get, SerializeOptions } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AllowAnonymous } from '@thallesp/nestjs-better-auth';
import { AppService, AppStatusResponseSchema } from './app.service.js';

@AllowAnonymous()
@ApiTags('App')
@Controller()
export class AppController {
  constructor(private readonly appService: AppService) {}

  @Get()
  @ApiOperation({ summary: 'Get API status' })
  @ApiOkResponse({ standardSchema: AppStatusResponseSchema })
  @SerializeOptions({ schema: AppStatusResponseSchema })
  getStatus() {
    return this.appService.getStatus();
  }
}

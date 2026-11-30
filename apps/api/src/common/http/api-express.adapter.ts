import { ExpressAdapter } from '@nestjs/platform-express';

export class ApiExpressAdapter extends ExpressAdapter {
  override setNotFoundHandler(
    handler: Parameters<ExpressAdapter['setNotFoundHandler']>[0],
  ): void {
    // Route unmatched paths through NestJS exception filters.
    super.setNotFoundHandler(handler);
  }
}

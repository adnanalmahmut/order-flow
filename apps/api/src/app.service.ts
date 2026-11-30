import { Injectable } from '@nestjs/common';
import { z } from 'zod';

export const AppStatusResponseSchema = z
  .object({
    service: z.string().meta({ example: 'order-flow-api' }),
    status: z.enum(['ok']),
  })
  .meta({ id: 'AppStatusResponseDto' });

export type AppStatus = z.infer<typeof AppStatusResponseSchema>;

@Injectable()
export class AppService {
  getStatus(): AppStatus {
    return {
      service: 'order-flow-api',
      status: 'ok',
    };
  }
}

import { z } from 'zod';

export const ReadinessResponseSchema = z
  .object({
    status: z.enum(['ok', 'error']),
    timestamp: z.string(),
    service: z.string(),
    environment: z.string(),
    checks: z.object({
      redis: z.enum(['ok', 'error']),
      database: z.enum(['ok', 'error']),
    }),
  })
  .meta({ id: 'ReadinessResponseDto' });

export type ReadinessResponseDto = z.infer<typeof ReadinessResponseSchema>;

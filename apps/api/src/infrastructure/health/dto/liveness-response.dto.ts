import { z } from 'zod';

export const LivenessResponseSchema = z
  .object({
    status: z.enum(['ok', 'error']),
    timestamp: z.string(),
    uptime: z.number(),
    service: z.string(),
    environment: z.string(),
  })
  .meta({ id: 'LivenessResponseDto' });

export type LivenessResponseDto = z.infer<typeof LivenessResponseSchema>;

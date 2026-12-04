import { defineConfig } from 'orval';

const input = { target: '../../apps/api/openapi.json' };

export default defineConfig({
  client: {
    input,
    output: {
      mode: 'tags-split',
      target: 'src/generated/endpoints',
      schemas: 'src/generated/model',
      client: 'react-query',
      httpClient: 'fetch',
      clean: true,
      // Typed header parameters (Idempotency-Key on checkout creation).
      headers: true,
      override: {
        mutator: { path: 'src/fetcher.ts', name: 'apiFetch' },
        fetch: { includeHttpResponseReturnType: false },
        query: {
          version: 5,
          signal: true,
          useQuery: true,
          useSuspenseQuery: false,
        },
      },
    },
  },
  schemas: {
    input,
    output: {
      mode: 'tags-split',
      target: 'src/generated/zod',
      client: 'zod',
      fileExtension: '.zod.ts',
      clean: true,
    },
  },
});

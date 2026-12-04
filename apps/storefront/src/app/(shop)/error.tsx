'use client';

import { ErrorState } from '@repo/ui/components/states';
import { Container, Section } from '@repo/ui/layout/container';

export default function ShopError({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <Section spacing="compact">
      <Container>
        <ErrorState
          title="This page could not be loaded"
          description="The store service did not respond. Try again in a moment."
          onRetry={reset}
        />
      </Container>
    </Section>
  );
}

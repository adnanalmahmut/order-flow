import { Button } from '@repo/ui/components/button';
import { EmptyState } from '@repo/ui/components/states';
import { Container, Section } from '@repo/ui/layout/container';
import Link from 'next/link';

export default function NotFound() {
  return (
    <Section spacing="compact">
      <Container>
        <EmptyState
          title="Page not found"
          description="The product or store may have been removed."
          action={
            <Button asChild>
              <Link href="/products">Browse products</Link>
            </Button>
          }
        />
      </Container>
    </Section>
  );
}

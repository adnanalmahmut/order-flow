import { Container, Section } from '@repo/ui/layout/container';

export default function HomePage() {
  return (
    <Section surface="tinted">
      <Container className="flex flex-col items-start gap-4">
        <h1 className="max-w-3xl text-h1 font-semibold tracking-tight">
          Independent stores, one checkout.
        </h1>
        <p className="max-w-reading text-body text-muted-foreground">
          Browse products from many stores, keep them in one cart and pay once.
        </p>
      </Container>
    </Section>
  );
}

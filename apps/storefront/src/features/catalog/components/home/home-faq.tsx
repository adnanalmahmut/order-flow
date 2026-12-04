import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from '@repo/ui/components/accordion';
import { Button } from '@repo/ui/components/button';
import { Eyebrow } from '@repo/ui/components/eyebrow';
import { Container, Section } from '@repo/ui/layout/container';
import { Info } from 'lucide-react';
import Link from 'next/link';

// Answers describe what the product does today; see docs/frontend/capability-gaps.md.
const FAQ = [
  {
    question: 'Can I buy from several stores at once?',
    answer:
      'Yes. Your cart holds products from any number of stores, and you check out and pay once. Each store prepares its own part of the order.',
  },
  {
    question: 'Do I need an account to order?',
    answer:
      'Yes. Create a free account with your email address to keep a cart, check out and follow your orders.',
  },
  {
    question: 'How do I pay?',
    answer:
      'You pay online after placing the order. The order is confirmed as soon as the payment provider confirms your payment.',
  },
  {
    question: 'What happens if an item runs out?',
    answer:
      'Stock is checked again at checkout and reserved while you pay, so you never pay for an item that is no longer available.',
  },
  {
    question: 'Which currency are prices in?',
    answer: 'All prices and totals are in US dollars.',
  },
];

/** KAF FaqBlock: centered heading, accordion and a single call to action. */
export function HomeFaq() {
  return (
    <Section spacing="none" aria-labelledby="faq-title">
      <Container size="reading" className="flex flex-col items-center">
        <div className="mb-6 flex flex-col items-center gap-2 text-center md:mb-9">
          <Eyebrow icon={<Info aria-hidden="true" />}>Questions</Eyebrow>
          <h2
            id="faq-title"
            className="text-3xl font-semibold tracking-tight lg:text-h2"
          >
            Good to know
          </h2>
          <p className="text-body text-muted-foreground">
            Answers to the questions shoppers ask most.
          </p>
        </div>
        <Accordion
          type="single"
          collapsible
          defaultValue="faq-0"
          className="mb-6 grid w-full gap-2"
        >
          {FAQ.map((item, index) => (
            <AccordionItem
              key={item.question}
              value={`faq-${index}`}
              className="rounded-sm border-0 bg-muted px-4"
            >
              <AccordionTrigger>{item.question}</AccordionTrigger>
              <AccordionContent>{item.answer}</AccordionContent>
            </AccordionItem>
          ))}
        </Accordion>
        <Button asChild variant="brand" arrow>
          <Link href="/products">Start shopping</Link>
        </Button>
      </Container>
    </Section>
  );
}

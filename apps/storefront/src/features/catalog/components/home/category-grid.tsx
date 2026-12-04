import type { CategoryDto } from '@repo/api-client/model';
import { Button } from '@repo/ui/components/button';
import { LoopDecoration } from '@repo/ui/components/loop-decoration';
import { Container, Section } from '@repo/ui/layout/container';
import {
  Briefcase,
  Coffee,
  CookingPot,
  PenLine,
  Tag,
  type LucideIcon,
} from 'lucide-react';
import Link from 'next/link';

const ICONS: Array<[RegExp, LucideIcon]> = [
  [/coffee|tea/i, Coffee],
  [/station|paper|pen/i, PenLine],
  [/home|kitchen/i, CookingPot],
  [/bag|travel/i, Briefcase],
];

function iconFor(name: string): LucideIcon {
  return ICONS.find(([pattern]) => pattern.test(name))?.[1] ?? Tag;
}

/** KAF ServiceGridBlock: an introduction beside a grid of category cards. */
export function CategoryGrid({ categories }: { categories: CategoryDto[] }) {
  if (categories.length === 0) return null;
  return (
    <Section
      surface="subtle"
      spacing="none"
      aria-labelledby="categories-title"
      className="overflow-hidden py-section-gap"
    >
      <div className="decor-bounds" aria-hidden="true">
        <LoopDecoration className="-start-60 -top-24 size-155 -rotate-20 opacity-15 md:-start-52 md:opacity-20" />
      </div>
      <Container className="relative z-10 flex flex-col items-stretch gap-6 md:grid md:grid-cols-[40%_55%] md:items-start md:gap-[5%]">
        <div className="md:pt-2">
          <h2
            id="categories-title"
            className="text-3xl font-semibold tracking-tight lg:text-h2"
          >
            What are you shopping for?
          </h2>
          <p className="mt-3 mb-5 text-body leading-relaxed text-muted-foreground">
            Every store lists its products in shared categories, so you can
            compare shops side by side and keep everything in one cart.
          </p>
          <Button asChild variant="outline" arrow>
            <Link href="/products">All products</Link>
          </Button>
        </div>
        <ul className="flex snap-x snap-mandatory gap-2.5 overflow-auto pb-2 sm:grid sm:grid-cols-2 sm:gap-3.5 sm:overflow-visible sm:pb-0">
          {categories.slice(0, 6).map((category) => {
            const Icon = iconFor(category.name);
            return (
              <li
                key={category.id}
                className="min-w-[82%] flex-none snap-start sm:min-w-0"
              >
                <Link
                  href={`/products?category=${category.id}`}
                  className="flex min-h-40 flex-col items-start rounded-md bg-background p-5 transition-shadow hover:shadow-floating md:min-h-33 md:px-5 md:py-4"
                >
                  <Icon
                    aria-hidden="true"
                    className="mb-1.5 size-6.5 text-primary dark:text-brand-ice"
                  />
                  <h3 className="mb-1 text-lg font-semibold md:text-base">
                    {category.name}
                  </h3>
                  <p className="text-sm leading-relaxed text-muted-foreground">
                    Shop {category.name.toLowerCase()} from every store.
                  </p>
                </Link>
              </li>
            );
          })}
        </ul>
      </Container>
    </Section>
  );
}

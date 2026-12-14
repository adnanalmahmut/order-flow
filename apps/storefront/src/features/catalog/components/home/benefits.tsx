import { Eyebrow } from '@repo/ui/components/eyebrow';
import { LoopDecoration } from '@repo/ui/components/loop-decoration';
import { Container, Section } from '@repo/ui/layout/container';
import { cn } from '@repo/ui/lib/utils';
import { ClipboardCheck, ShoppingCart, Store } from 'lucide-react';
import type { ReactNode } from 'react';

function Benefit({
  blue = false,
  icon,
  title,
  children,
  decoration,
  className,
}: {
  blue?: boolean;
  icon: ReactNode;
  title: ReactNode;
  children: ReactNode;
  decoration: string;
  className?: string;
}) {
  return (
    <li
      className={cn(
        'relative flex flex-col items-center justify-center gap-3 overflow-hidden rounded-lg px-5 text-center',
        blue
          ? 'min-h-96 bg-brand py-12 text-on-brand md:min-h-108'
          : 'min-h-80 bg-card-tinted py-10 md:min-h-96',
        className,
      )}
    >
      <LoopDecoration
        className={cn(
          decoration,
          blue ? 'text-loop-blue opacity-60' : 'text-loop-light opacity-80',
        )}
      />
      <span
        className={cn(
          'relative z-10 grid size-20 place-items-center rounded-full [&_svg]:size-9',
          blue
            ? 'bg-white/10 text-highlight'
            : 'bg-background text-primary dark:text-brand-ice',
        )}
      >
        {icon}
      </span>
      <h3 className="relative z-10 text-2xl leading-tight font-semibold">
        {title}
      </h3>
      <p
        className={cn(
          'relative z-10 max-w-68 text-sm leading-relaxed',
          blue ? 'text-on-brand-muted' : 'text-muted-foreground',
        )}
      >
        {children}
      </p>
    </li>
  );
}

/** Storefront benefits band: three cards, the middle one highlighted in brand blue. */
export function Benefits() {
  return (
    <Section spacing="none" aria-labelledby="benefits-title">
      <Container>
        <div className="mb-6 flex flex-col items-center gap-2 text-center md:mb-9">
          <Eyebrow>Why OrderFlow</Eyebrow>
          <h2
            id="benefits-title"
            className="text-3xl font-semibold tracking-tight text-balance lg:text-h2"
          >
            Small shops, one simple checkout
          </h2>
        </div>
        <ul className="flex flex-col items-stretch gap-3 sm:grid sm:grid-cols-2 md:grid-cols-3 md:items-end md:gap-5">
          <Benefit
            icon={<Store aria-hidden="true" />}
            title="Discover independent shops"
            decoration="-end-50 -top-39 size-82"
          >
            Browse every store on OrderFlow, or search the whole catalog at
            once.
          </Benefit>
          <Benefit
            blue
            icon={<ShoppingCart aria-hidden="true" />}
            title={
              <>
                One cart,
                <br />
                <span className="text-highlight">one payment</span>
              </>
            }
            decoration="-end-38 top-10 size-110"
          >
            Add products from different stores and pay for them together.
          </Benefit>
          <Benefit
            icon={<ClipboardCheck aria-hidden="true" />}
            title="Follow every order"
            decoration="-start-31 -bottom-45 size-82"
            className="sm:col-span-full md:col-span-1"
          >
            See each store's part of your order and its status in your account.
          </Benefit>
        </ul>
      </Container>
    </Section>
  );
}

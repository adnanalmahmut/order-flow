import type { PublicProductDto } from '@repo/api-client/model';
import { Button } from '@repo/ui/components/button';
import { Eyebrow } from '@repo/ui/components/eyebrow';
import { LoopDecoration } from '@repo/ui/components/loop-decoration';
import { MoneyText } from '@repo/ui/components/money-text';
import { Ticker } from '@repo/ui/components/ticker';
import { Container } from '@repo/ui/layout/container';
import {
  BadgeCheck,
  CreditCard,
  PackageCheck,
  ShoppingBag,
  Store,
  Truck,
} from 'lucide-react';
import Link from 'next/link';

import { productPath } from '../../utils/paths';
import { ProductImage } from '../product-image';

const TICKER = [
  { icon: <Store aria-hidden="true" />, label: 'Independent stores' },
  {
    icon: <ShoppingBag aria-hidden="true" />,
    label: 'One cart for every store',
  },
  { icon: <CreditCard aria-hidden="true" />, label: 'Pay once at checkout' },
  {
    icon: <PackageCheck aria-hidden="true" />,
    label: 'Stock confirmed at checkout',
  },
  { icon: <Truck aria-hidden="true" />, label: 'Each store ships its part' },
  { icon: <BadgeCheck aria-hidden="true" />, label: 'Prices in US dollars' },
];

/** Storefront hero: copy and actions at the start, showcase at the end, ticker underneath. */
export function HomeHero({
  products,
  storeCount,
}: {
  products: PublicProductDto[];
  storeCount: number;
}) {
  const showcase = products.filter((product) => product.images[0]).slice(0, 3);
  return (
    <div className="hero-band relative -mt-nav pt-nav">
      <section
        aria-labelledby="home-title"
        className="relative flex items-center md:min-h-110 lg:min-h-120"
      >
        <div className="decor-bounds" aria-hidden="true">
          <LoopDecoration
            variant="hero"
            className="-end-28 -bottom-32 size-118 text-loop-hero opacity-75 md:end-0 md:-top-8 md:bottom-auto md:size-130 md:opacity-85 lg:end-[13%]"
          />
          <LoopDecoration className="-bottom-124 start-[6%] hidden size-155 text-loop-hero-soft opacity-30 md:block" />
        </div>
        <Container className="relative z-10 flex flex-col items-stretch gap-0 md:grid md:min-h-110 md:grid-cols-[46%_54%] md:items-center lg:min-h-120">
          <div className="relative z-20 pt-7 pb-0 sm:mx-auto sm:max-w-120 md:m-0 md:max-w-118 md:pt-10 md:pb-16">
            <Eyebrow>Independent stores, one checkout</Eyebrow>
            <h1
              id="home-title"
              className="mt-3 mb-3 text-4xl leading-tight font-semibold tracking-tight text-balance md:mb-4 lg:text-[3.25rem]"
            >
              Shop small stores in one place
            </h1>
            <p className="text-body leading-relaxed text-muted-foreground md:max-w-102 md:text-lg">
              Find products from independent shops, keep them in one cart and
              pay once. Each store ships its own part of your order.
            </p>
            <div className="mt-5 flex flex-wrap items-center gap-2.5 md:mt-6">
              <Button asChild variant="brand" arrow>
                <Link href="/products">Browse products</Link>
              </Button>
              <Button asChild variant="outline">
                <Link href="/stores">Explore stores</Link>
              </Button>
            </div>
            {storeCount > 0 ? (
              <p className="mt-5 text-sm text-muted-foreground md:mt-6">
                <b className="text-primary">{storeCount}</b>{' '}
                {storeCount === 1 ? 'store is' : 'stores are'} selling on
                OrderFlow right now.
              </p>
            ) : null}
          </div>
          {showcase.length > 0 ? <HeroShowcase products={showcase} /> : null}
        </Container>
      </section>
      <Ticker items={TICKER} label="Why shop on OrderFlow" />
    </div>
  );
}

/** Hero showcase: live catalog products framed in cards, layered over the loop ribbon. */
function HeroShowcase({ products }: { products: PublicProductDto[] }) {
  const placements = [
    'md:absolute md:start-[4%] md:top-[10%] md:w-[38%] md:-rotate-4',
    'md:absolute md:end-[2%] md:top-[4%] md:w-[36%] md:rotate-3',
    'md:absolute md:bottom-[4%] md:start-[34%] md:z-10 md:w-[36%] md:rotate-1',
  ];
  return (
    <ul className="relative mt-6 grid grid-cols-3 gap-2.5 pb-8 md:mt-0 md:block md:h-full md:min-h-105 md:pb-0">
      {products.map((product, index) => (
        <li
          key={product.id}
          className={`overflow-hidden rounded-lg bg-background shadow-glass ${placements[index]}`}
        >
          <Link href={productPath(product)} className="group block">
            <ProductImage
              image={product.images[0]}
              name={product.name}
              priority
              className="transition-transform duration-300 group-hover:scale-[1.03]"
            />
            <span className="hidden items-center justify-between gap-2 px-4 py-3 text-sm md:flex">
              <span className="truncate font-semibold">{product.name}</span>
              <MoneyText
                minor={product.priceMinor}
                className="font-semibold text-primary"
              />
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

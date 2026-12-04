import { Button } from '@repo/ui/components/button';
import { LoopDecoration } from '@repo/ui/components/loop-decoration';
import { Container, Section } from '@repo/ui/layout/container';
import {
  Boxes,
  ClipboardList,
  PackageOpen,
  Receipt,
  Store,
  UserCheck,
} from 'lucide-react';

const STEPS = [
  { label: 'Apply', value: 'Online application', icon: ClipboardList },
  { label: 'Review', value: 'By the OrderFlow team', icon: UserCheck },
  { label: 'Open', value: 'Publish your store', icon: Store },
  { label: 'List', value: 'Products and images', icon: PackageOpen },
  { label: 'Stock', value: 'Track inventory', icon: Boxes },
  { label: 'Sell', value: 'Your part of each order', icon: Receipt },
];

/** KAF OfferBlock: the blue panel, here inviting independent shops to sell. */
export function MerchantOffer({ merchantOrigin }: { merchantOrigin?: string }) {
  if (!merchantOrigin) return null;
  return (
    <Section spacing="none" aria-labelledby="sell-title">
      <Container>
        <div className="relative overflow-hidden rounded-md bg-brand px-4 py-8 text-on-brand md:rounded-xl md:px-14 md:py-12">
          <div className="decor-bounds" aria-hidden="true">
            <LoopDecoration className="-end-20 -top-52 size-212 -rotate-15 text-loop-panel opacity-65" />
          </div>
          <div className="relative z-10">
            <div className="mb-6 flex flex-col gap-4 md:mb-9 md:grid md:grid-cols-[1fr_1.05fr] md:items-start md:gap-[13%]">
              <h2
                id="sell-title"
                className="text-3xl leading-snug font-semibold tracking-tight md:text-h2"
              >
                <span className="text-highlight">Run a shop?</span> Sell it
                <br />
                on OrderFlow
              </h2>
              <div>
                <p className="text-sm leading-relaxed text-on-brand-muted">
                  Apply to open a store. Once the OrderFlow team approves you,
                  you publish your store, list products and manage stock and
                  orders from the merchant dashboard.
                </p>
                <Button asChild variant="yellow" arrow className="mt-4">
                  <a href={`${merchantOrigin}/apply`}>Apply to sell</a>
                </Button>
              </div>
            </div>
            <ul className="grid grid-cols-2 gap-2 md:grid-cols-3 md:gap-2.5">
              {STEPS.map(({ label, value, icon: Icon }) => (
                <li
                  key={label}
                  className="flex min-h-18 items-center justify-between gap-1 rounded-sm border border-white/10 bg-white/5 p-2.5 md:min-h-17 md:gap-2.5 md:p-3.5"
                >
                  <span className="flex flex-col leading-normal">
                    <small className="text-xs text-on-brand-muted">
                      {label}
                    </small>
                    <b className="text-xs font-semibold sm:text-sm md:text-base">
                      {value}
                    </b>
                  </span>
                  <Icon
                    aria-hidden="true"
                    className="size-5 flex-none text-brand-ice opacity-60 sm:size-6 md:size-8"
                  />
                </li>
              ))}
            </ul>
          </div>
        </div>
      </Container>
    </Section>
  );
}

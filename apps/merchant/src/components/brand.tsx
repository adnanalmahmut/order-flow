import { Logo } from '@repo/ui/components/logo';
import Link from 'next/link';

/** The OrderFlow logo linking to this application's start, with its name. */
export function Brand() {
  return (
    <Link href="/" className="flex flex-none items-center gap-2.5 rounded-xs">
      <Logo size="sm" alt="OrderFlow" />
      <span className="rounded-full bg-secondary px-2 py-0.5 text-2xs font-semibold text-secondary-foreground">
        Merchant
      </span>
    </Link>
  );
}

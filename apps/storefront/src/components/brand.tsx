import Link from 'next/link';

/** OrderFlow mark: KAF blue with the yellow accent. */
export function Brand() {
  return (
    <Link
      href="/"
      className="flex items-center gap-2 rounded-full text-base font-semibold tracking-tight text-foreground"
    >
      <span
        aria-hidden="true"
        className="flex size-8 items-center justify-center rounded-full bg-brand text-xs font-bold text-brand-foreground"
      >
        OF
      </span>
      OrderFlow
    </Link>
  );
}

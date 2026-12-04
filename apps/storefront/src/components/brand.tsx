import { Logo } from '@repo/ui/components/logo';
import Link from 'next/link';

/** The OrderFlow logo linking home (KAF ui/Logo.tsx placement). */
export function Brand({ size = 'md' }: { size?: 'sm' | 'md' | 'lg' }) {
  return (
    <Link href="/" className="inline-block flex-none rounded-xs">
      <Logo size={size} alt="OrderFlow home" />
    </Link>
  );
}

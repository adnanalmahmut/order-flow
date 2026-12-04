import { cn } from '../lib/utils';

// KAF ui/LoopDecoration.tsx: the brand's looping ribbon, drawn in on load.
// Decorative only; callers place it for this LTR layout.
const HERO_PATH =
  'M20 -20C170 40 340 195 338 325C330 470 140 545 112 434C75 310 315 188 435 320C495 385 520 490 545 720';
const DEFAULT_PATH =
  'M-50 20C200 40 450 300 280 490C155 630 -20 490 80 345C185 190 500 390 530 170C555 -8 390 -30 360 105C318 290 540 380 690 333';

export function LoopDecoration({
  className,
  variant = 'default',
}: {
  className?: string;
  variant?: 'default' | 'hero';
}) {
  const hero = variant === 'hero';
  return (
    <svg
      className={cn(
        'loop pointer-events-none absolute z-0 size-125 overflow-visible text-loop-light',
        hero && 'loop-hero',
        className,
      )}
      viewBox="0 0 600 600"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d={hero ? HERO_PATH : DEFAULT_PATH}
        stroke="currentColor"
        strokeWidth={hero ? 74 : 65}
        strokeLinecap="butt"
      />
    </svg>
  );
}

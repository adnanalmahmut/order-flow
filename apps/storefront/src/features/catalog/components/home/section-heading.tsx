import { Eyebrow } from '@repo/ui/components/eyebrow';
import type { ReactNode } from 'react';

/** Centered section heading with eyebrow, title and optional supporting line. */
export function SectionHeading({
  id,
  eyebrow,
  title,
  description,
}: {
  id: string;
  eyebrow: ReactNode;
  title: ReactNode;
  description?: ReactNode;
}) {
  return (
    <div className="mb-6 flex flex-col items-center gap-2 text-center md:mb-9">
      <Eyebrow>{eyebrow}</Eyebrow>
      <h2
        id={id}
        className="text-3xl font-semibold tracking-tight text-balance lg:text-h2"
      >
        {title}
      </h2>
      {description ? (
        <p className="max-w-reading text-body text-muted-foreground">
          {description}
        </p>
      ) : null}
    </div>
  );
}

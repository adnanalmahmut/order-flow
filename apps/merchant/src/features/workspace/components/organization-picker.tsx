import { AccessShell } from '@repo/ui/layout/access-shell';
import { ChevronRight } from 'lucide-react';
import type { Route } from 'next';
import Link from 'next/link';

import { Brand } from '@/components/brand';

export function OrganizationPicker({
  organizations,
}: {
  organizations: Array<{ id: string; name: string }>;
}) {
  return (
    <AccessShell
      brand={<Brand />}
      title="Choose a store"
      description={
        <ul className="flex flex-col gap-2 text-start">
          {organizations.map((organization) => (
            <li key={organization.id}>
              <Link
                href={`/o/${organization.id}` as Route}
                className="flex items-center justify-between rounded-sm border bg-background px-4 py-3 text-sm font-semibold text-foreground hover:bg-accent"
              >
                {organization.name}
                <ChevronRight
                  aria-hidden="true"
                  className="size-4 text-muted-foreground"
                />
              </Link>
            </li>
          ))}
        </ul>
      }
    />
  );
}

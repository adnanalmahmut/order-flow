'use client';

import { apiFetch } from '@repo/api-client/fetcher';
import { describeError } from '@repo/api-client/messages';
import { Avatar } from '@repo/ui/components/avatar';
import { Badge } from '@repo/ui/components/badge';
import { Card } from '@repo/ui/components/card';
import { PageHeader } from '@repo/ui/components/page-header';
import { Skeleton } from '@repo/ui/components/skeleton';
import { ErrorState } from '@repo/ui/components/states';
import { useQuery } from '@tanstack/react-query';

import { useWorkspace } from '@/features/workspace';

interface Member {
  id: string;
  role: string;
  createdAt: string;
  user: { name: string; email: string };
}

const ROLE = { owner: 'Owner', admin: 'Admin', member: 'Member' } as Record<
  string,
  string
>;

export function TeamView() {
  const { organizationId } = useWorkspace();
  const members = useQuery({
    queryKey: ['merchant', organizationId, 'members'],
    queryFn: ({ signal }) =>
      apiFetch<{ members: Member[] }>(
        `/api/auth/organization/list-members?organizationId=${encodeURIComponent(organizationId)}`,
        { signal },
      ).then((r) => r.members),
  });
  return (
    <>
      <PageHeader
        title="Team"
        description="People who can work on this store. Inviting new members is not available yet."
      />
      {members.isPending ? <Skeleton className="h-40 w-full" /> : null}
      {members.isError ? (
        <ErrorState
          description={describeError(members.error)}
          onRetry={() => void members.refetch()}
        />
      ) : null}
      {members.data ? (
        <Card padding="none" className="gap-0">
          <ul className="divide-y">
            {members.data.map((member) => (
              <li key={member.id} className="flex items-center gap-3 px-5 py-4">
                <Avatar name={member.user.name} />
                <div className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-sm font-semibold">
                    {member.user.name}
                  </span>
                  <span className="truncate text-xs text-muted-foreground">
                    {member.user.email}
                  </span>
                </div>
                <Badge
                  tone={member.role === 'owner' ? 'primary' : 'neutral'}
                  size="sm"
                >
                  {ROLE[member.role] ?? member.role}
                </Badge>
              </li>
            ))}
          </ul>
        </Card>
      ) : null}
    </>
  );
}

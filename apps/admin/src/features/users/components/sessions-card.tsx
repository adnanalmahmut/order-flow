'use client';

import { describeError } from '@repo/api-client/messages';
import { Button } from '@repo/ui/components/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@repo/ui/components/card';
import { ConfirmDialog } from '@repo/ui/components/confirm-dialog';
import { DateTime } from '@repo/ui/components/date-time';
import { Skeleton } from '@repo/ui/components/skeleton';
import { toast } from '@repo/ui/components/toaster';
import { useState } from 'react';

import { useCan } from '@/features/console';

import {
  useRevokeSessions,
  useUserSessions,
  type PlatformUser,
} from '../api/user-queries';
import { useManageable } from './user-actions';

const iso = (value: string | Date) => new Date(value).toISOString();

export function SessionsCard({ user }: { user: PlatformUser }) {
  const canList = useCan('session', 'list');
  const canRevoke = useCan('session', 'revoke');
  const manageable = useManageable(user);
  const sessions = useUserSessions(user.id, canList);
  const revoke = useRevokeSessions(user.id);
  const [confirming, setConfirming] = useState(false);
  if (!canList) return null;
  const count = sessions.data?.length ?? 0;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Sessions</CardTitle>
        <CardDescription>
          Devices currently signed in to this account.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {sessions.isPending ? <Skeleton className="h-16 w-full" /> : null}
        {sessions.isError ? (
          <p role="alert" className="text-sm text-danger">
            {describeError(sessions.error)}
          </p>
        ) : null}
        {sessions.data && count === 0 ? (
          <p className="text-sm text-muted-foreground">No active sessions.</p>
        ) : null}
        {count > 0 ? (
          <ul className="divide-y text-sm">
            {sessions.data!.map((session) => (
              <li key={session.id} className="flex flex-col gap-0.5 py-2.5">
                <span className="truncate">
                  {session.userAgent || 'Unknown device'}
                </span>
                <span className="text-xs text-muted-foreground">
                  Signed in <DateTime value={iso(session.createdAt)} />
                  {session.ipAddress ? ` · ${session.ipAddress}` : ''}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
      </CardContent>
      {canRevoke && manageable && count > 0 ? (
        <CardFooter>
          <Button variant="outline" onClick={() => setConfirming(true)}>
            Sign out everywhere
          </Button>
        </CardFooter>
      ) : null}
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={`Sign ${user.name} out everywhere?`}
        description="Every session ends. They can sign in again unless banned."
        confirmLabel="Sign out everywhere"
        tone="destructive"
        pending={revoke.isPending}
        onConfirm={() =>
          revoke.mutate(undefined, {
            onSuccess: () => {
              setConfirming(false);
              toast.success('All sessions ended');
            },
            onError: (error) => {
              setConfirming(false);
              toast.error(describeError(error));
            },
          })
        }
      />
    </Card>
  );
}

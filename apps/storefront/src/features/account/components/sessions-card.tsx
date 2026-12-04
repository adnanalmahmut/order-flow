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
import { DateTime } from '@repo/ui/components/date-time';
import { Skeleton } from '@repo/ui/components/skeleton';
import { toast } from '@repo/ui/components/toaster';
import { Monitor } from 'lucide-react';

import {
  useDeviceSessions,
  useSignOutOtherDevices,
} from '../api/account-queries';

function deviceName(userAgent: string | null | undefined): string {
  if (!userAgent) return 'Unknown device';
  const browser = /Firefox\//.test(userAgent)
    ? 'Firefox'
    : /Edg\//.test(userAgent)
      ? 'Edge'
      : /Chrome\//.test(userAgent)
        ? 'Chrome'
        : /Safari\//.test(userAgent)
          ? 'Safari'
          : 'Browser';
  const system = /Windows/.test(userAgent)
    ? 'Windows'
    : /Mac OS X/.test(userAgent)
      ? 'macOS'
      : /Android/.test(userAgent)
        ? 'Android'
        : /iPhone|iPad/.test(userAgent)
          ? 'iOS'
          : /Linux/.test(userAgent)
            ? 'Linux'
            : '';
  return system ? `${browser} on ${system}` : browser;
}

export function SessionsCard({
  currentSessionId,
}: {
  currentSessionId: string;
}) {
  const sessions = useDeviceSessions();
  const signOutOthers = useSignOutOtherDevices();
  const others =
    sessions.data?.filter((s) => s.id !== currentSessionId).length ?? 0;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Signed-in devices</CardTitle>
        <CardDescription>
          Sessions last seven days and renew while you use OrderFlow.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {sessions.isPending ? (
          <Skeleton className="h-16 w-full" />
        ) : sessions.isError ? (
          <p role="alert" className="text-sm text-danger">
            {describeError(sessions.error)}
          </p>
        ) : (
          <ul className="divide-y">
            {sessions.data.map((session) => (
              <li
                key={session.id}
                className="flex items-center gap-3 py-3 text-sm"
              >
                <Monitor
                  aria-hidden="true"
                  className="size-4 text-muted-foreground"
                />
                <span className="flex-1">
                  {deviceName(session.userAgent)}
                  {session.id === currentSessionId ? (
                    <span className="ms-2 text-xs font-semibold text-success">
                      This device
                    </span>
                  ) : null}
                </span>
                <span className="text-xs text-muted-foreground">
                  Since <DateTime value={session.createdAt} style="date" />
                </span>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
      <CardFooter>
        <Button
          variant="outline"
          disabled={others === 0}
          pending={signOutOthers.isPending}
          onClick={() =>
            signOutOthers.mutate(undefined, {
              onSuccess: () => toast.success('Signed out of other devices'),
              onError: (error) => toast.error(describeError(error)),
            })
          }
        >
          Sign out other devices
        </Button>
      </CardFooter>
    </Card>
  );
}

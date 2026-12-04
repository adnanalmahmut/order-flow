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
import { Input } from '@repo/ui/components/input';
import { Label } from '@repo/ui/components/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@repo/ui/components/select';
import { toast } from '@repo/ui/components/toaster';
import { useState } from 'react';

import { useAdministrator, useCan } from '@/features/console';

import {
  useBanUser,
  useSetRole,
  useUnbanUser,
  type PlatformUser,
} from '../api/user-queries';
import { ROLE_LABEL } from './user-badges';

const BAN_REASON_MAX = 200;

/** Mirrors the API: only a super administrator manages a super administrator, and nobody acts on themselves here. */
export function useManageable(user: PlatformUser): boolean {
  const administrator = useAdministrator();
  const isSuperAdmin = administrator.role.split(',').includes('super_admin');
  const targetIsSuperAdmin = (user.role ?? '')
    .split(',')
    .includes('super_admin');
  return (
    user.id !== administrator.userId && (isSuperAdmin || !targetIsSuperAdmin)
  );
}

export function AccessCard({ user }: { user: PlatformUser }) {
  const manageable = useManageable(user);
  const canBan = useCan('user', 'ban');
  const ban = useBanUser(user.id);
  const unban = useUnbanUser(user.id);
  const [confirming, setConfirming] = useState<'ban' | 'unban' | null>(null);
  const [reason, setReason] = useState('');
  const mutation = confirming === 'unban' ? unban : ban;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Access</CardTitle>
        <CardDescription>
          {user.banned
            ? 'This account is banned and cannot sign in.'
            : 'This account can sign in.'}
        </CardDescription>
      </CardHeader>
      {user.banned && user.banReason ? (
        <CardContent className="text-sm">
          <span className="font-semibold">Reason: </span>
          {user.banReason}
        </CardContent>
      ) : null}
      {canBan && manageable ? (
        <CardFooter>
          {user.banned ? (
            <Button variant="outline" onClick={() => setConfirming('unban')}>
              Unban user
            </Button>
          ) : (
            <Button variant="destructive" onClick={() => setConfirming('ban')}>
              Ban user
            </Button>
          )}
        </CardFooter>
      ) : null}
      {!manageable ? (
        <CardFooter className="text-xs text-muted-foreground">
          {user.role?.includes('super_admin')
            ? 'Only a super admin can manage this account.'
            : 'Manage your own account from the account menu.'}
        </CardFooter>
      ) : null}
      <ConfirmDialog
        open={confirming !== null}
        onOpenChange={(open) => !open && setConfirming(null)}
        title={
          confirming === 'unban' ? `Unban ${user.name}?` : `Ban ${user.name}?`
        }
        description={
          confirming === 'unban'
            ? 'They can sign in again.'
            : 'They are signed out everywhere and cannot sign in until unbanned.'
        }
        confirmLabel={confirming === 'unban' ? 'Unban user' : 'Ban user'}
        tone={confirming === 'unban' ? 'default' : 'destructive'}
        pending={mutation.isPending}
        onConfirm={() =>
          mutation.mutate(reason.trim(), {
            onSuccess: () => {
              toast.success(
                confirming === 'unban' ? 'User unbanned' : 'User banned',
              );
              setConfirming(null);
              setReason('');
            },
            onError: (error) => {
              setConfirming(null);
              toast.error(describeError(error));
            },
          })
        }
      >
        {confirming === 'ban' ? (
          <div className="flex flex-col gap-2">
            <Label htmlFor="ban-reason">Reason (optional)</Label>
            <Input
              id="ban-reason"
              value={reason}
              maxLength={BAN_REASON_MAX}
              onChange={(event) => setReason(event.target.value)}
            />
          </div>
        ) : null}
      </ConfirmDialog>
    </Card>
  );
}

export function RoleCard({ user }: { user: PlatformUser }) {
  const manageable = useManageable(user);
  const canSetRole = useCan('user', 'set-role');
  const setRole = useSetRole(user.id);
  const current = user.role || 'user';
  const [role, setRoleDraft] = useState(current);
  const [confirming, setConfirming] = useState(false);
  if (!canSetRole || !manageable) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Platform role</CardTitle>
        <CardDescription>
          Admins run day-to-day operations. Super admins can also change roles.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        <Label htmlFor="platform-role">Role</Label>
        <Select value={role} onValueChange={setRoleDraft}>
          <SelectTrigger id="platform-role" className="max-w-60">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {Object.entries(ROLE_LABEL).map(([value, label]) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </CardContent>
      <CardFooter>
        <Button disabled={role === current} onClick={() => setConfirming(true)}>
          Change role
        </Button>
      </CardFooter>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={`Make ${user.name} ${ROLE_LABEL[role] ?? role}?`}
        description="The new role applies to their next request."
        confirmLabel="Change role"
        pending={setRole.isPending}
        onConfirm={() =>
          setRole.mutate(role, {
            onSuccess: () => {
              setConfirming(false);
              toast.success('Role changed');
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

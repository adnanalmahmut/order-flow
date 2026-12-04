'use client';

import { useAuth } from '@repo/api-client/auth-controller';
import { describeError } from '@repo/api-client/messages';
import { Avatar } from '@repo/ui/components/avatar';
import { Button } from '@repo/ui/components/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@repo/ui/components/dropdown-menu';
import { toast } from '@repo/ui/components/toaster';
import { LogOut } from 'lucide-react';
import type { ReactNode } from 'react';

/** Sign-in entry when signed out; the account menu when signed in. */
export function AccountMenu({ children }: { children?: ReactNode }) {
  const auth = useAuth();
  if (auth.status === 'loading') return null;
  if (!auth.session) {
    return (
      <div className="flex items-center gap-1">
        <Button
          size="sm"
          variant="ghost"
          className="hidden sm:inline-flex"
          onClick={() => auth.openAuth({ view: 'sign-up' })}
        >
          Create account
        </Button>
        <Button size="sm" onClick={() => auth.openAuth()}>
          Sign in
        </Button>
      </div>
    );
  }
  const { user } = auth.session;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={`Account menu for ${user.name}`}
          className="cursor-pointer rounded-full"
        >
          <Avatar name={user.name} className="size-8" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-60">
        <DropdownMenuLabel className="grid gap-0.5 font-normal">
          <span className="truncate text-sm font-semibold text-foreground">
            {user.name}
          </span>
          <span className="truncate text-xs">{user.email}</span>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        {children}
        <DropdownMenuItem
          onSelect={() => {
            auth
              .signOut()
              .catch((error: unknown) => toast.error(describeError(error)));
          }}
        >
          <LogOut aria-hidden="true" /> Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

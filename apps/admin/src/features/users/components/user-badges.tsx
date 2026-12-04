import { Badge } from '@repo/ui/components/badge';

export const ROLE_LABEL: Record<string, string> = {
  user: 'Customer',
  admin: 'Admin',
  super_admin: 'Super admin',
};

export function RoleBadge({ role }: { role?: string | null }) {
  const name = role || 'user';
  return (
    <Badge tone={name === 'user' ? 'neutral' : 'primary'} size="sm">
      {ROLE_LABEL[name] ?? name}
    </Badge>
  );
}

export function BannedBadge() {
  return (
    <Badge tone="danger" size="sm">
      Banned
    </Badge>
  );
}

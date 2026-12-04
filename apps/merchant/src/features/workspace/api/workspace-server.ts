import 'server-only';

import { organizationStoreControllerReadV1 } from '@repo/api-client/endpoints/store-management';
import { apiFetch } from '@repo/api-client/fetcher';
import type { ManagedStoreDto } from '@repo/api-client/model';
import { ApiProblem } from '@repo/api-client/problem';
import { getServerSession, serverRequestInit } from '@repo/api-client/server';
import type { Session } from '@repo/api-client/session';

export interface OrganizationSummary {
  id: string;
  name: string;
  slug: string;
}

interface FullOrganization extends OrganizationSummary {
  members: Array<{ userId: string; role: string }>;
}

/** Organizations the signed-in user belongs to (Better Auth). */
export async function listOrganizations(): Promise<OrganizationSummary[]> {
  return apiFetch<OrganizationSummary[]>(
    '/api/auth/organization/list',
    await serverRequestInit(),
  );
}

export type WorkspaceAccess =
  | { kind: 'anonymous' }
  | { kind: 'forbidden'; session: Session }
  | {
      kind: 'granted';
      session: Session;
      organization: OrganizationSummary;
      role: string;
      store: ManagedStoreDto;
    };

/**
 * Whether the visitor may open this organization's workspace, and with which
 * role. The API checks membership again on every request.
 */
export async function getWorkspaceAccess(
  organizationId: string,
): Promise<WorkspaceAccess> {
  const session = await getServerSession();
  if (!session) return { kind: 'anonymous' };
  const init = await serverRequestInit();
  try {
    const [organization, store] = await Promise.all([
      apiFetch<FullOrganization>(
        `/api/auth/organization/get-full-organization?organizationId=${encodeURIComponent(organizationId)}`,
        init,
      ),
      organizationStoreControllerReadV1(organizationId, init),
    ]);
    const role = organization.members.find(
      (member) => member.userId === session.user.id,
    )?.role;
    if (!role) return { kind: 'forbidden', session };
    return {
      kind: 'granted',
      session,
      organization: {
        id: organization.id,
        name: organization.name,
        slug: organization.slug,
      },
      role,
      store,
    };
  } catch (error) {
    if (
      error instanceof ApiProblem &&
      error.status >= 400 &&
      error.status < 500
    )
      return { kind: 'forbidden', session };
    throw error;
  }
}

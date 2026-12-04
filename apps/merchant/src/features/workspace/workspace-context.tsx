'use client';

import {
  hasOrganizationPermission,
  type OrganizationResource,
  type OrganizationStatements,
} from '@repo/authz-policy';
import { createContext, useContext, type ReactNode } from 'react';

export interface Workspace {
  organizationId: string;
  organizationName: string;
  role: string;
}

const WorkspaceContext = createContext<Workspace | null>(null);

export function WorkspaceProvider({
  workspace,
  children,
}: {
  workspace: Workspace;
  children: ReactNode;
}) {
  return (
    <WorkspaceContext.Provider value={workspace}>
      {children}
    </WorkspaceContext.Provider>
  );
}

export function useWorkspace(): Workspace {
  const workspace = useContext(WorkspaceContext);
  if (!workspace)
    throw new Error('useWorkspace must be used inside a workspace route.');
  return workspace;
}

/** Whether the member's role grants an action: hides controls only; the API decides. */
export function useCan<R extends OrganizationResource>(
  resource: R,
  action: OrganizationStatements[R][number],
): boolean {
  return hasOrganizationPermission(useWorkspace().role, resource, action);
}

/** Workspace-relative path, for example workspacePath(id, '/products'). */
export function workspacePath(organizationId: string, path = ''): string {
  return `/o/${organizationId}${path}`;
}

'use client';

import {
  hasGlobalPermission,
  type GlobalResource,
  type GlobalStatements,
} from '@repo/authz-policy';
import { createContext, useContext, type ReactNode } from 'react';

export interface Administrator {
  userId: string;
  role: string;
}

const AdminContext = createContext<Administrator | null>(null);

export function AdminProvider({
  administrator,
  children,
}: {
  administrator: Administrator;
  children: ReactNode;
}) {
  return (
    <AdminContext.Provider value={administrator}>
      {children}
    </AdminContext.Provider>
  );
}

export function useAdministrator(): Administrator {
  const administrator = useContext(AdminContext);
  if (!administrator)
    throw new Error('useAdministrator must be used inside the console.');
  return administrator;
}

/** Whether the administrator's role grants an action: hides controls only; the API decides. */
export function useCan<R extends GlobalResource>(
  resource: R,
  action: GlobalStatements[R][number],
): boolean {
  return hasGlobalPermission(useAdministrator().role, resource, action);
}

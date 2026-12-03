/** The session as the browser sees it: the proxy removes the session token. */
export interface SessionUser {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  role?: string | null;
  banned?: boolean | null;
  image?: string | null;
}

export interface SessionInfo {
  id: string;
  userId: string;
  expiresAt: string;
  activeOrganizationId?: string | null;
}

export interface Session {
  user: SessionUser;
  session: SessionInfo;
}

export const sessionQueryKey = ['auth', 'session'] as const;

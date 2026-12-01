import { defineRelations } from 'drizzle-orm';
import * as authSchema from './infrastructure/database/schema/auth.schema.js';

import { merchantApplications } from './modules/onboarding/onboarding.tables.js';
import { stores } from './modules/stores/stores.tables.js';

/**
 * Single source of truth for Drizzle schemas and relations across the application.
 *
 * Infrastructure tables (Better Auth) remain under `infrastructure/database/schema/`,
 * while future business modules own `modules/<name>/<name>.tables.ts` and compose here.
 */
export const databaseSchema = {
  ...authSchema,
  merchantApplications,
  stores,
};

export const appRelations = defineRelations(databaseSchema, (r) => ({
  user: {
    sessions: r.many.session(),
    accounts: r.many.account(),
    members: r.many.member(),
    invitations: r.many.invitation(),
  },
  session: {
    user: r.one.user({
      from: r.session.userId,
      to: r.user.id,
    }),
  },
  account: {
    user: r.one.user({
      from: r.account.userId,
      to: r.user.id,
    }),
  },
  organization: {
    members: r.many.member(),
    invitations: r.many.invitation(),
  },
  member: {
    organization: r.one.organization({
      from: r.member.organizationId,
      to: r.organization.id,
    }),
    user: r.one.user({
      from: r.member.userId,
      to: r.user.id,
    }),
  },
  invitation: {
    organization: r.one.organization({
      from: r.invitation.organizationId,
      to: r.organization.id,
    }),
    inviter: r.one.user({
      from: r.invitation.inviterId,
      to: r.user.id,
    }),
  },
}));

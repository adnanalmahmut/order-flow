import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import {
  member,
  organization,
  user,
} from '../../infrastructure/database/schema/auth.schema.js';

export const stores = pgTable(
  'stores',
  {
    id: uuid().primaryKey(),
    organizationId: text('organization_id')
      .notNull()
      .unique()
      .references(() => organization.id, { onDelete: 'restrict' }),
    ownerUserId: text('owner_user_id')
      .notNull()
      .unique()
      .references(() => user.id, { onDelete: 'restrict' }),
    ownerRole: text('owner_role').notNull().default('owner'),
    name: text().notNull(),
    slug: text().notNull().unique(),
    description: text().notNull(),
    status: text({ enum: ['draft', 'active', 'suspended'] })
      .notNull()
      .default('draft'),
    currency: text().notNull().default('USD'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique('store_id_organization_unique').on(t.id, t.organizationId),
    unique('store_id_owner_unique').on(t.id, t.ownerUserId),
    check('store_owner_role', sql`${t.ownerRole} = 'owner'`),
    check('store_currency_usd', sql`${t.currency} = 'USD'`),
    check('store_status', sql`${t.status} in ('draft','active','suspended')`),
    foreignKey({
      name: 'store_owner_membership_fk',
      columns: [t.organizationId, t.ownerUserId, t.ownerRole],
      foreignColumns: [member.organizationId, member.userId, member.role],
    })
      .onDelete('restrict')
      .onUpdate('restrict'),
  ],
);

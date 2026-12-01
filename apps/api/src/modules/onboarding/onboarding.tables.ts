import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { user } from '../../infrastructure/database/schema/auth.schema.js';
import { stores } from '../stores/stores.tables.js';

export const merchantApplications = pgTable(
  'merchant_applications',
  {
    id: uuid().primaryKey(),
    applicantUserId: text('applicant_user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'restrict' }),
    proposedStoreName: text('proposed_store_name').notNull(),
    businessDescription: text('business_description').notNull(),
    contactPhone: text('contact_phone').notNull(),
    countryCode: text('country_code').notNull(),
    status: text({ enum: ['pending', 'approved', 'rejected'] })
      .notNull()
      .default('pending'),
    reviewerUserId: text('reviewer_user_id').references(() => user.id, {
      onDelete: 'restrict',
    }),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    rejectionReason: text('rejection_reason'),
    approvedStoreId: uuid('approved_store_id'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index('application_created_page').on(t.createdAt.desc(), t.id.desc()),
    index('application_status_page').on(
      t.status,
      t.createdAt.desc(),
      t.id.desc(),
    ),
    index('application_applicant_page').on(
      t.applicantUserId,
      t.createdAt.desc(),
      t.id.desc(),
    ),
    uniqueIndex('application_open_applicant')
      .on(t.applicantUserId)
      .where(sql`${t.status} in ('pending','approved')`),
    foreignKey({
      name: 'application_store_owner_fk',
      columns: [t.approvedStoreId, t.applicantUserId],
      foreignColumns: [stores.id, stores.ownerUserId],
    }).onDelete('restrict'),
    check(
      'application_distinct_reviewer',
      sql`${t.applicantUserId} <> ${t.reviewerUserId}`,
    ),
    check(
      'application_review_state',
      sql`
    (${t.status} = 'pending' and ${t.reviewerUserId} is null and ${t.reviewedAt} is null and ${t.rejectionReason} is null and ${t.approvedStoreId} is null)
    or (${t.status} = 'approved' and ${t.reviewerUserId} is not null and ${t.reviewedAt} is not null and ${t.rejectionReason} is null and ${t.approvedStoreId} is not null)
    or (${t.status} = 'rejected' and ${t.reviewerUserId} is not null and ${t.reviewedAt} is not null and ${t.rejectionReason} is not null and length(trim(${t.rejectionReason})) between 5 and 1000 and ${t.approvedStoreId} is null)`,
    ),
  ],
);

import { Injectable } from '@nestjs/common';
import { InjectDrizzle } from '@nestjs/drizzle';
import { desc, eq, lt } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type {
  Database,
  DatabaseTransaction,
} from '../../infrastructure/database/database.types.js';
import { user } from '../../infrastructure/database/schema/auth.schema.js';
import { merchantApplications as applications } from './onboarding.tables.js';
import { OnboardingException } from './onboarding.exception.js';
import type { z } from 'zod';
import type {
  applicationQuerySchema,
  submissionSchema,
} from './onboarding.schemas.js';

@Injectable()
export class OnboardingRepository {
  constructor(@InjectDrizzle() private readonly db: Database) {}

  transaction<T>(work: (tx: DatabaseTransaction) => Promise<T>) {
    return this.db.transaction(work);
  }

  async account(tx: DatabaseTransaction, id: string) {
    const [account] = await tx
      .select({
        role: user.role,
        verified: user.emailVerified,
        banned: user.banned,
        banExpires: user.banExpires,
      })
      .from(user)
      .where(eq(user.id, id))
      .for('share');
    if (
      !account ||
      (account.banned &&
        (!account.banExpires || account.banExpires > new Date()))
    )
      throw new OnboardingException('MERCHANT_INELIGIBLE');
    return account;
  }

  async insert(
    tx: DatabaseTransaction,
    applicantUserId: string,
    values: z.infer<typeof submissionSchema>,
  ) {
    const [row] = await tx
      .insert(applications)
      .values({ ...values, id: randomUUID(), applicantUserId })
      .onConflictDoNothing()
      .returning();
    if (!row) throw new OnboardingException('APPLICATION_CONFLICT');
    return row;
  }
  async lock(tx: DatabaseTransaction, id: string) {
    const [row] = await tx
      .select()
      .from(applications)
      .where(eq(applications.id, id))
      .for('update');
    if (!row) throw new OnboardingException('APPLICATION_NOT_FOUND');
    return row;
  }
  async decide(
    tx: DatabaseTransaction,
    id: string,
    reviewerUserId: string,
    decision:
      | { status: 'approved'; approvedStoreId: string }
      | { status: 'rejected'; rejectionReason: string },
  ) {
    const reviewedAt = new Date();
    const [row] = await tx
      .update(applications)
      .set({ ...decision, reviewerUserId, reviewedAt, updatedAt: reviewedAt })
      .where(eq(applications.id, id))
      .returning();
    return row!;
  }
  async read(id: string) {
    const [row] = await this.db
      .select()
      .from(applications)
      .where(eq(applications.id, id));
    if (!row) throw new OnboardingException('APPLICATION_NOT_FOUND');
    return row;
  }
  async latest(applicant: string) {
    const [row] = await this.db
      .select()
      .from(applications)
      .where(eq(applications.applicantUserId, applicant))
      .orderBy(desc(applications.createdAt), desc(applications.id))
      .limit(1);
    if (!row) throw new OnboardingException('APPLICATION_NOT_FOUND');
    return row;
  }
  async list({ limit, cursor }: z.infer<typeof applicationQuerySchema>) {
    const rows = await this.db
      .select()
      .from(applications)
      .where(cursor ? lt(applications.id, cursor) : undefined)
      .orderBy(desc(applications.id))
      .limit(limit + 1);
    const items = rows.slice(0, limit);
    return { items, nextCursor: rows.length > limit ? items.at(-1)!.id : null };
  }
}

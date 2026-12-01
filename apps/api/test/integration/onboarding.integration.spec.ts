import { randomUUID } from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test, type TestingModule } from '@nestjs/testing';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import {
  member,
  organization,
  user,
} from '../../src/infrastructure/database/schema/auth.schema.js';
import { merchantApplications as applications } from '../../src/modules/onboarding/onboarding.tables.js';
import { OnboardingService } from '../../src/modules/onboarding/onboarding.service.js';
import { OnboardingRepository } from '../../src/modules/onboarding/onboarding.repository.js';
import { stores } from '../../src/modules/stores/stores.tables.js';

describe('merchant application transactions', () => {
  let module: TestingModule;
  let db: Database;
  let service: OnboardingService;
  let admin: string;
  const values = {
    proposedStoreName: 'North Market',
    businessDescription: 'A local farm shop.',
    countryCode: 'US',
    contactPhone: '+12025550121',
  };
  async function account(role = 'user') {
    const id = randomUUID();
    await db.insert(user).values({
      id,
      name: 'Test',
      email: id + '@example.test',
      emailVerified: true,
      role,
    });
    return id;
  }
  beforeAll(async () => {
    module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    db = module.get(getDrizzleToken());
    service = module.get(OnboardingService);
    admin = await account('admin');
  });
  afterAll(async () => {
    await module?.close();
  });

  it('serializes duplicate submissions and approvals and protects persisted ownership', async () => {
    const owner = await account();
    const attempts = await Promise.allSettled([
      service.submit(owner, values),
      service.submit(owner, values),
    ]);
    expect(
      attempts.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    const pending = await service.latest(owner);
    const results = await Promise.all([
      service.review(admin, pending.id),
      service.review(admin, pending.id),
    ]);
    expect(results[0]).toEqual(results[1]);
    const owned = await db
      .select()
      .from(stores)
      .where(eq(stores.ownerUserId, owner));
    expect(owned).toHaveLength(1);
    const store = owned[0]!;
    expect(store).toMatchObject({
      id: results[0].approvedStoreId,
      status: 'draft',
      currency: 'USD',
    });
    const members = await db
      .select()
      .from(member)
      .where(eq(member.organizationId, store.organizationId));
    expect(members).toHaveLength(1);
    expect(members[0]).toMatchObject({ userId: owner, role: 'owner' });
    await expect(
      db.delete(member).where(eq(member.id, members[0]!.id)),
    ).rejects.toThrow();
    await expect(
      db.update(stores).set({ slug: 'changed' }).where(eq(stores.id, store.id)),
    ).rejects.toThrow();
    await expect(
      db.insert(member).values({
        id: randomUUID(),
        organizationId: store.organizationId,
        userId: admin,
        role: 'admin, owner',
        createdAt: new Date(),
      }),
    ).rejects.toThrow();
    await expect(db.delete(user).where(eq(user.id, owner))).rejects.toThrow();
    await expect(
      service.review(admin, pending.id, 'Conflicting decision'),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('rolls back all provisioning writes on final decision failure', async () => {
    const owner = await account();
    const application = await service.submit(owner, values);
    const before = await db.$count(organization);
    const fault = vi
      .spyOn(module.get(OnboardingRepository), 'decide')
      .mockRejectedValueOnce(new Error('Injected persistence failure'));
    try {
      await expect(service.review(admin, application.id)).rejects.toThrow();
    } finally {
      fault.mockRestore();
    }
    expect(await db.$count(organization)).toBe(before);
    expect(await db.$count(member, eq(member.userId, owner))).toBe(0);
    expect(await db.$count(stores, eq(stores.ownerUserId, owner))).toBe(0);
    expect((await service.read(application.id)).status).toBe('pending');
  });

  it('preserves rejection history and arbitrates conflicting decisions', async () => {
    const owner = await account();
    const first = await service.submit(owner, values);
    const rejected = await service.review(
      admin,
      first.id,
      'Incomplete details',
    );
    expect(await service.review(admin, first.id, 'Incomplete details')).toEqual(
      rejected,
    );
    await expect(
      service.review(admin, first.id, 'Another reason'),
    ).rejects.toMatchObject({ status: 409 });
    await expect(service.review(admin, first.id)).rejects.toMatchObject({
      status: 409,
    });
    const next = await service.submit(owner, values);
    const decisions = await Promise.allSettled([
      service.review(admin, next.id),
      service.review(admin, next.id, 'Incomplete details'),
    ]);
    expect(
      decisions.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    const current = await service.read(next.id);
    expect(await db.$count(stores, eq(stores.ownerUserId, owner))).toBe(
      current.status === 'approved' ? 1 : 0,
    );
    expect(await service.read(first.id)).toEqual(rejected);
  });

  it('uses current eligibility and denies self-review', async () => {
    const owner = await account();
    const pending = await service.submit(owner, values);
    for (const changes of [
      { emailVerified: false },
      { emailVerified: true, banned: true },
      { banned: false, role: 'admin' },
    ]) {
      await db.update(user).set(changes).where(eq(user.id, owner));
      await expect(service.review(admin, pending.id)).rejects.toMatchObject({
        status: 403,
      });
    }
    await expect(
      service.review(owner, pending.id, 'Self review'),
    ).rejects.toMatchObject({ status: 403 });
    expect((await service.read(pending.id)).status).toBe('pending');
  });
  it('paginates by exact database creation time and UUID within the requested scope', async () => {
    const applicant = await account(),
      outsider = await account();
    const ids = Array.from({ length: 4 }, () => randomUUID()).sort();
    const created = [
      '2026-01-01 00:00:00.000002+00',
      '2026-01-01 00:00:00.000001+00',
      '2026-01-01 00:00:00.000001+00',
      '2026-01-01 00:00:00.000000+00',
    ];
    for (const [i, id] of ids.entries()) {
      await db.insert(applications).values({
        ...values,
        id,
        applicantUserId: applicant,
        createdAt: sql`${created[i]}::timestamptz`,
        status: 'rejected',
        reviewerUserId: admin,
        reviewedAt: new Date(),
        rejectionReason: 'Rejected request',
      });
    }
    const foreign = await service.submit(outsider, values);
    const first = await service.list({ limit: 2 }, applicant);
    expect(first.items.map((r) => r.id)).toEqual([ids[0], ids[2]]);
    const second = await service.list(
      { limit: 2, cursor: first.nextCursor! },
      applicant,
    );
    expect(second.items.map((r) => r.id)).toEqual([ids[1], ids[3]]);
    expect(second.nextCursor).toBeNull();
    expect(
      (await service.list({ limit: 2, cursor: foreign.id }, applicant)).items,
    ).toEqual([]);
    expect(
      (await service.list({ limit: 100, status: 'pending' })).items.map(
        (r) => r.status,
      ),
    ).toEqual(expect.arrayContaining(['pending']));
    expect(
      (await service.list({ limit: 100, status: 'pending' })).items.every(
        (r) => r.status === 'pending',
      ),
    ).toBe(true);
  });
  it('distinguishes eligibility, duplicate submissions, self-review and conflicting decisions', async () => {
    const id = await account();
    const code = (value: string) => ({ response: { code: value } });
    await db.update(user).set({ emailVerified: false }).where(eq(user.id, id));
    await expect(service.submit(id, values)).rejects.toMatchObject(
      code('EMAIL_VERIFICATION_REQUIRED'),
    );
    await db.update(user).set({ emailVerified: true }).where(eq(user.id, id));
    const pending = await service.submit(id, values);
    await expect(service.submit(id, values)).rejects.toMatchObject(
      code('MERCHANT_APPLICATION_ALREADY_PENDING'),
    );
    await expect(service.review(id, pending.id)).rejects.toMatchObject(
      code('MERCHANT_SELF_REVIEW_FORBIDDEN'),
    );
    await db.update(user).set({ banned: true }).where(eq(user.id, id));
    await expect(service.review(admin, pending.id)).rejects.toMatchObject(
      code('MERCHANT_APPLICANT_NO_LONGER_ELIGIBLE'),
    );
    await db.update(user).set({ banned: false }).where(eq(user.id, id));
    const approved = await service.review(admin, pending.id);
    await db
      .update(stores)
      .set({ name: 'Changed', status: 'active' })
      .where(eq(stores.id, approved.approvedStoreId!));
    expect(await service.review(admin, pending.id)).toEqual(approved);
    await expect(service.submit(id, values)).rejects.toMatchObject(
      code('MERCHANT_ALREADY_EXISTS'),
    );
    await expect(
      service.review(admin, pending.id, 'Rejected later'),
    ).rejects.toMatchObject(code('MERCHANT_APPLICATION_INVALID_STATE'));
  });
});

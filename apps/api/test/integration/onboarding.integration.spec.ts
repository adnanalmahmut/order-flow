import { randomUUID } from 'node:crypto';
import { getDrizzleToken } from '@nestjs/drizzle';
import { Test, type TestingModule } from '@nestjs/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import type { Database } from '../../src/infrastructure/database/database.types.js';
import {
  member,
  organization,
  user,
} from '../../src/infrastructure/database/schema/auth.schema.js';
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
});

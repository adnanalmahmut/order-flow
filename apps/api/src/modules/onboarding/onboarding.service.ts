import { Injectable } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { provisionOrganization } from '../../infrastructure/authentication/provision-organization.js';
import { AuthorizationService } from '../../infrastructure/authorization/authorization.service.js';
import type { DatabaseTransaction } from '../../infrastructure/database/database.types.js';
import { StoresFacade } from '../stores/stores.facade.js';
import { OnboardingRepository } from './onboarding.repository.js';
import { OnboardingException } from './onboarding.exception.js';
import type {
  submissionSchema,
  applicationQuerySchema,
} from './onboarding.schemas.js';
import type { merchantApplications } from './onboarding.tables.js';

function response(row: typeof merchantApplications.$inferSelect) {
  return {
    ...row,
    reviewedAt: row.reviewedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
@Injectable()
export class OnboardingService {
  constructor(
    private readonly repo: OnboardingRepository,
    private readonly stores: StoresFacade,
    private readonly authorization: AuthorizationService,
    private readonly logger: PinoLogger,
  ) {}

  private async eligible(tx: DatabaseTransaction, id: string) {
    const account = await this.repo.account(tx, id);
    if (
      !account.verified ||
      account.role !== 'user' ||
      (await this.stores.hasStore(tx, id))
    )
      throw new OnboardingException('MERCHANT_INELIGIBLE');
  }

  async submit(actor: string, values: z.infer<typeof submissionSchema>) {
    const row = await this.repo.transaction(async (tx) => {
      await this.eligible(tx, actor);
      return this.repo.insert(tx, actor, values);
    });
    this.logger.info({
      event: 'merchant_application_submitted',
      applicationId: row.id,
    });
    return response(row);
  }
  async latest(actor: string) {
    return response(await this.repo.latest(actor));
  }
  async read(id: string) {
    return response(await this.repo.read(id));
  }
  async list(query: z.infer<typeof applicationQuerySchema>) {
    const { items, nextCursor } = await this.repo.list(query);
    return { items: items.map(response), nextCursor };
  }
  async review(actor: string, id: string, rejectionReason?: string) {
    const action = rejectionReason === undefined ? 'approve' : 'reject';
    const { row, changed } = await this.repo.transaction(async (tx) => {
      const application = await this.repo.lock(tx, id);
      const reviewer = await this.repo.account(tx, actor);
      if (
        application.applicantUserId === actor ||
        !this.authorization.canPlatform(reviewer.role, {
          merchantApplication: [action],
        })
      )
        throw new OnboardingException('MERCHANT_INELIGIBLE');
      if (application.status !== 'pending') {
        if (
          (action === 'approve' && application.status === 'approved') ||
          (application.status === 'rejected' &&
            application.rejectionReason === rejectionReason)
        )
          return { row: application, changed: false };
        throw new OnboardingException('APPLICATION_CONFLICT');
      }
      if (rejectionReason !== undefined)
        return {
          row: await this.repo.decide(tx, id, actor, {
            status: 'rejected',
            rejectionReason,
          }),
          changed: true,
        };
      const ownerUserId = application.applicantUserId;
      await this.eligible(tx, ownerUserId);
      const storeId = randomUUID();
      const name = application.proposedStoreName;
      const prefix =
        name
          .normalize('NFKD')
          .replace(/\p{M}/gu, '')
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '') || 'store';
      const slug = `${prefix}-${storeId}`;
      const organizationId = await provisionOrganization(
        tx,
        ownerUserId,
        name,
        slug,
      );
      await this.stores.createDraft(tx, {
        id: storeId,
        organizationId,
        ownerUserId,
        name,
        slug,
        description: application.businessDescription,
      });
      return {
        row: await this.repo.decide(tx, id, actor, {
          status: 'approved',
          approvedStoreId: storeId,
        }),
        changed: true,
      };
    });
    if (changed)
      this.logger.info({
        event: 'merchant_application_reviewed',
        applicationId: id,
        status: row.status,
      });
    return response(row);
  }
}

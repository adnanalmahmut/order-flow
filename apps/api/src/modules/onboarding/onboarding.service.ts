import { Injectable } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { provisionOrganization } from '../../infrastructure/authentication/provision-organization.js';
import { GlobalForbiddenException } from '../../infrastructure/authorization/exceptions/global-forbidden.exception.js';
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

export function storeSlug(name: string, id: string) {
  const prefix =
    name
      .normalize('NFKD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .slice(0, 120 - id.length - 1)
      .replace(/^-|-$/g, '') || 'store';
  return `${prefix}-${id}`;
}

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

  private async eligible(tx: DatabaseTransaction, id: string, review = false) {
    const account = await this.repo.account(tx, id);
    const unavailable =
      !account ||
      account.role !== 'user' ||
      (account.banned &&
        (!account.banExpires || account.banExpires > new Date()));
    const fallback = review
      ? 'MERCHANT_APPLICANT_NO_LONGER_ELIGIBLE'
      : 'MERCHANT_INELIGIBLE';
    if (unavailable) throw new OnboardingException(fallback);
    if (!account.verified)
      throw new OnboardingException(
        review ? fallback : 'EMAIL_VERIFICATION_REQUIRED',
      );
    if (await this.stores.hasStore(tx, id))
      throw new OnboardingException(
        review ? fallback : 'MERCHANT_ALREADY_EXISTS',
      );
  }

  async submit(actor: string, values: z.infer<typeof submissionSchema>) {
    const row = await this.repo.transaction(async (tx) => {
      await this.eligible(tx, actor);
      const created = await this.repo.insert(tx, actor, values);
      if (created) return created;
      if (await this.stores.hasStore(tx, actor))
        throw new OnboardingException('MERCHANT_ALREADY_EXISTS');
      throw new OnboardingException('MERCHANT_APPLICATION_ALREADY_PENDING');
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
  async list(
    query: z.infer<typeof applicationQuerySchema>,
    applicant?: string,
  ) {
    const { items, nextCursor } = await this.repo.list(query, applicant);
    return { items: items.map(response), nextCursor };
  }
  async review(actor: string, id: string, rejectionReason?: string) {
    const action = rejectionReason === undefined ? 'approve' : 'reject';
    const { row, changed, identity } = await this.repo.transaction(
      async (tx) => {
        const application = await this.repo.lock(tx, id);
        const reviewer = await this.repo.account(tx, actor);
        if (application.applicantUserId === actor)
          throw new OnboardingException('MERCHANT_SELF_REVIEW_FORBIDDEN');
        if (
          !reviewer ||
          (reviewer.banned &&
            (!reviewer.banExpires || reviewer.banExpires > new Date())) ||
          !this.authorization.canPlatform(reviewer.role, {
            merchantApplication: [action],
          })
        )
          throw new GlobalForbiddenException();
        if (application.status !== 'pending') {
          if (
            (action === 'approve' && application.status === 'approved') ||
            (application.status === 'rejected' &&
              application.rejectionReason === rejectionReason)
          )
            return {
              row: application,
              changed: false,
              identity: application.approvedStoreId
                ? await this.stores.provisionedIdentity(
                    tx,
                    application.approvedStoreId,
                  )
                : undefined,
            };
          throw new OnboardingException('MERCHANT_APPLICATION_INVALID_STATE');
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
        await this.eligible(tx, ownerUserId, true);
        const storeId = randomUUID();
        const name = application.proposedStoreName;
        const slug = storeSlug(name, storeId);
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
          identity: { id: storeId, slug, organizationId },
        };
      },
    );
    if (changed)
      this.logger.info({
        event: 'merchant_application_reviewed',
        applicationId: id,
        status: row.status,
      });
    if (identity)
      return {
        ...response(row),
        organizationId: identity.organizationId,
        store: {
          id: identity.id,
          slug: identity.slug,
          name: row.proposedStoreName,
          description: row.businessDescription,
          currency: 'USD',
          status: 'draft',
        },
      };
    return response(row);
  }
}

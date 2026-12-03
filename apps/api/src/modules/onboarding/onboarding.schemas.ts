import { z } from 'zod';

// Assigned ISO 3166-1 alpha-2 codes, excluding reserved and user-assigned codes.
const countries = new Set(
  'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW'.split(
    ' ',
  ),
);

export const submissionSchema = z
  .strictObject({
    proposedStoreName: z.string().trim().min(3).max(100),
    businessDescription: z.string().trim().min(10).max(2000),
    contactPhone: z
      .string()
      .trim()
      .regex(/^\+[1-9]\d{1,14}$/),
    countryCode: z
      .string()
      .trim()
      .toUpperCase()
      .refine((code) => countries.has(code), 'Invalid country code'),
  })
  .meta({ id: 'MerchantApplicationRequestDto' });

export const rejectionSchema = z
  .strictObject({
    rejectionReason: z.string().trim().min(5).max(1000),
  })
  .meta({ id: 'RejectMerchantApplicationRequestDto' });

export const applicationSchema = z
  .object({
    id: z.uuid(),
    applicantUserId: z.string(),
    ...submissionSchema.shape,
    status: z.enum(['pending', 'approved', 'rejected']),
    reviewerUserId: z.string().nullable(),
    reviewedAt: z.iso.datetime().nullable(),
    rejectionReason: z.string().nullable(),
    approvedStoreId: z.uuid().nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .meta({ id: 'MerchantApplicationDto' });

export const applicationPageSchema = z
  .object({
    items: z.array(applicationSchema),
    nextCursor: z.uuid().nullable(),
  })
  .meta({ id: 'MerchantApplicationPageDto' });

export const historyQuerySchema = z.strictObject({
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const applicationQuerySchema = historyQuerySchema.extend({
  status: applicationSchema.shape.status.optional(),
});

export const approvalSchema = applicationSchema
  .extend({
    status: z.literal('approved'),
    approvedStoreId: z.uuid(),
    reviewerUserId: z.string(),
    reviewedAt: z.iso.datetime(),
    organizationId: z.string(),
    store: z.object({
      id: z.uuid(),
      slug: z.string(),
      name: z.string(),
      description: z.string(),
      currency: z.literal('USD'),
      status: z.literal('draft'),
    }),
  })
  .meta({ id: 'MerchantApplicationApprovalDto' });

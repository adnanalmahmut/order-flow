import {
  applicantControllerSubmitV1BodyBusinessDescriptionMax as DESCRIPTION_MAX,
  applicantControllerSubmitV1BodyBusinessDescriptionMin as DESCRIPTION_MIN,
  applicantControllerSubmitV1BodyContactPhoneRegExp as PHONE,
  applicantControllerSubmitV1BodyProposedStoreNameMax as NAME_MAX,
  applicantControllerSubmitV1BodyProposedStoreNameMin as NAME_MIN,
} from '@repo/api-client/schemas/merchant-applications';
import { z } from 'zod';

// Limits come from the generated API contract; the messages are English UX.
export const applicationSchema = z.object({
  proposedStoreName: z
    .string()
    .trim()
    .min(NAME_MIN, `Use at least ${NAME_MIN} characters.`)
    .max(NAME_MAX, `Use at most ${NAME_MAX} characters.`),
  businessDescription: z
    .string()
    .trim()
    .min(DESCRIPTION_MIN, `Use at least ${DESCRIPTION_MIN} characters.`)
    .max(DESCRIPTION_MAX, `Use at most ${DESCRIPTION_MAX} characters.`),
  contactPhone: z
    .string()
    .trim()
    .regex(PHONE, 'Use international format, for example +14155550101.'),
  countryCode: z.string().length(2, 'Choose a country.'),
});

export type ApplicationValues = z.infer<typeof applicationSchema>;

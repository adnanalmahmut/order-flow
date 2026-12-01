import { ApiException } from '../../common/exceptions/api.exception.js';

const errors = {
  MERCHANT_INELIGIBLE: [403, 'Account is ineligible for this action.'],
  EMAIL_VERIFICATION_REQUIRED: [403, 'Verify your email before applying.'],
  MERCHANT_ALREADY_EXISTS: [409, 'The applicant already owns a store.'],
  MERCHANT_APPLICATION_ALREADY_PENDING: [
    409,
    'The applicant already has a pending application.',
  ],
  MERCHANT_APPLICATION_INVALID_STATE: [
    409,
    'The requested decision conflicts with the recorded decision.',
  ],
  MERCHANT_SELF_REVIEW_FORBIDDEN: [
    403,
    'Applicants cannot review their own applications.',
  ],
  MERCHANT_APPLICANT_NO_LONGER_ELIGIBLE: [
    403,
    'The applicant is no longer eligible for approval.',
  ],
  APPLICATION_NOT_FOUND: [404, 'Merchant application not found.'],
} as const;

export class OnboardingException extends ApiException {
  constructor(code: keyof typeof errors) {
    const [statusCode, message] = errors[code];
    super({ statusCode, message, error: message, code });
  }
}

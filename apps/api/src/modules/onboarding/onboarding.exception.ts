import { ApiException } from '../../common/exceptions/api.exception.js';

const errors = {
  MERCHANT_INELIGIBLE: [403, 'Account is ineligible for this action.'],
  APPLICATION_CONFLICT: [
    409,
    'The application conflicts with an existing application or decision.',
  ],
  APPLICATION_NOT_FOUND: [404, 'Merchant application not found.'],
} as const;

export class OnboardingException extends ApiException {
  constructor(code: keyof typeof errors) {
    const [statusCode, message] = errors[code];
    super({ statusCode, message, error: message, code });
  }
}

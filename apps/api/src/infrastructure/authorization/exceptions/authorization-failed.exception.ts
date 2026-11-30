import { HttpStatus } from '@nestjs/common';
import { ApiException } from '../../../common/exceptions/api.exception.js';

type AuthorizationFailureReason =
  | 'conflicting_access_policy'
  | 'invalid_policy'
  | 'unknown_role'
  | 'unsupported_transport'
  | 'membership_lookup_failed'
  | 'permission_evaluation_failed';

export class AuthorizationFailedException extends ApiException {
  constructor(public readonly reason: AuthorizationFailureReason) {
    super(
      {
        statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
        error: 'Internal Server Error',
        message: 'Authorization could not be completed',
        code: 'AUTHORIZATION_FAILED',
      },
      {
        event: 'authorization_failed',
        code: 'AUTHORIZATION_FAILED',
        reason,
        message: 'Authorization failed',
      },
    );
  }
}

import { ApiException } from '../../common/exceptions/api.exception.js';
export class StoreNotFoundException extends ApiException {
  constructor() {
    super({
      statusCode: 404,
      error: 'Store Not Found',
      code: 'STORE_NOT_FOUND',
      message: 'Store not found.',
    });
  }
}
export class StoreTransitionException extends ApiException {
  constructor() {
    super({
      statusCode: 409,
      error: 'Store State Conflict',
      code: 'STORE_STATE_CONFLICT',
      message: 'The current store status does not allow this transition.',
    });
  }
}

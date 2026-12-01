import { ApiException } from '../../common/exceptions/api.exception.js';
export class CatalogException extends ApiException {
  constructor(code: 'CATALOG_NOT_FOUND' | 'CATALOG_CONFLICT') {
    const missing = code === 'CATALOG_NOT_FOUND';
    const message = missing
      ? 'Catalog resource not found.'
      : 'Catalog change conflicts with its current state.';
    super({ code, statusCode: missing ? 404 : 409, error: message, message });
  }
}

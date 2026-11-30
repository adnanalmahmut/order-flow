import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import {
  REQUEST_ID_HEADER,
  getRequestId,
  resolveRequestId,
} from './request-id.js';

function createMockRequest(
  headers: Record<string, string | string[] | undefined> = {},
  id?: string | number,
) {
  return { headers, id } as unknown as IncomingMessage & {
    id?: string | number;
  };
}

function createMockResponse() {
  const setHeader = vi.fn();
  return {
    response: { setHeader } as unknown as ServerResponse,
    setHeader,
  };
}

describe('request-id', () => {
  it('reuses existing valid req.id and sets header', () => {
    const req = createMockRequest({}, 'existing-req-id');
    const { response, setHeader } = createMockResponse();

    expect(resolveRequestId(req, response)).toBe('existing-req-id');
    expect(setHeader).toHaveBeenCalledWith(
      REQUEST_ID_HEADER,
      'existing-req-id',
    );
  });

  it('uses valid incoming x-request-id header when req.id is absent', () => {
    const req = createMockRequest({ 'x-request-id': 'trace_123:abc' });
    const { response, setHeader } = createMockResponse();

    const id = resolveRequestId(req, response);
    expect(id).toBe('trace_123:abc');
    expect(req.id).toBe('trace_123:abc');
    expect(setHeader).toHaveBeenCalledWith(REQUEST_ID_HEADER, 'trace_123:abc');
  });

  it('rejects invalid x-request-id header and generates a UUID', () => {
    const req = createMockRequest({ 'x-request-id': 'bad id with spaces!' });
    const { response } = createMockResponse();

    const id = resolveRequestId(req, response);
    expect(id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(req.id).toBe(id);
  });

  it('returns "unknown" when no valid request ID exists', () => {
    const req = createMockRequest({ 'x-request-id': 'invalid value' });
    expect(getRequestId(req)).toBe('unknown');
  });
});

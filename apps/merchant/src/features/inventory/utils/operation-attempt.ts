import { ApiProblem } from '@repo/api-client/problem';

/**
 * One operationId per adjustment attempt. The same id is reused only when the
 * identical adjustment is retried after a transport failure, so the API can
 * apply it at most once; anything else gets a new id.
 */
export class OperationAttempt<TBody> {
  private pending: { operationId: string; fingerprint: string } | null = null;

  constructor(
    private readonly newId: () => string = () => crypto.randomUUID(),
  ) {}

  idFor(body: TBody): string {
    const fingerprint = JSON.stringify(body);
    if (this.pending?.fingerprint !== fingerprint)
      this.pending = { operationId: this.newId(), fingerprint };
    return this.pending.operationId;
  }

  /** Keeps the id only when the outcome is unknown (network failure or 5xx). */
  settle(error: unknown): void {
    const unknownOutcome = error instanceof ApiProblem && error.isServerError;
    if (!unknownOutcome) this.pending = null;
  }
}

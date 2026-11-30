import { SetMetadata } from '@nestjs/common';

/** Explicitly opts into the global AuthGuard's session-only protection. */
export const AuthenticatedOnly = () => SetMetadata('AUTHENTICATED_ONLY', true);

import { appEnv } from '../config/env.js';
import { ApiError } from '../errors/api-error.js';

export function validateRequestOrigin(origin: string | undefined): void {
  const parsed = origin && URL.parse(origin);
  // A browser sends a serialized origin, without credentials, a path, or a list of origins.
  if (!parsed || parsed.origin !== origin || parsed.origin !== appEnv.appOrigin) {
    throw new ApiError('INVALID_ORIGIN');
  }
}

export { validateRequestOrigin as validateRegistrationOrigin };

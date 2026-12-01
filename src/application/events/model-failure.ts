import type { JsonObject } from '../../contracts/messages/json.js';

/** Only public, stable failure categories may leave the engine. */
export function publicModelFailure(modelCode: unknown): JsonObject | undefined {
  if (typeof modelCode === 'string' &&
    ['authentication_required', 'permission', 'rate_limited', 'timeout', 'transport', 'invalid_response', 'unsupported'].includes(modelCode)) {
    return { code: modelCode.toUpperCase(), message: 'Model provider request failed' };
  }
  return undefined;
}

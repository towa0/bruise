import type { InjectedEvent } from './inject.js';

export const RATE_LIMIT_BODY = 'Too Many Requests';

export function respondWithRateLimit(event: InjectedEvent): undefined {
  event.controller.respondWith(
    new Response(RATE_LIMIT_BODY, { status: 429, statusText: 'Too Many Requests', headers: { 'content-type': 'text/plain', 'retry-after': '1' } }),
  );
}

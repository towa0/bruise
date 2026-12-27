import type { InjectedObservation, InjectedVerdict } from '../core/index.js';
import { classifyRefused } from './refused.js';
import { classifyMalformedJson } from './malformed-json.js';
import { classifyServerError } from './server-error.js';

export { classifyBlackHole, hasDeadline } from './blackhole.js';
export { classifyRefused } from './refused.js';
export { classifyMalformedJson } from './malformed-json.js';
export { classifyServerError } from './server-error.js';
export { testShowed } from './evidence.js';

export function classifyInjected(observation: InjectedObservation): InjectedVerdict {
  switch (observation.kind) {
    case 'connection-refused':
      return classifyRefused(observation);
    case 'http-500':
    case 'http-429':
      return classifyServerError(observation);
    case 'malformed-json':
      return classifyMalformedJson(observation);
  }
}

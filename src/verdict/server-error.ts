import type { InjectedObservation, InjectedVerdict } from '../core/index.js';
import { escapedReason, notEscapedBecause, unattributedReason } from './evidence.js';

function after(attempts: number): string {
  return attempts === 1 ? '' : ` after ${attempts} attempts`;
}

const SERVER_ERROR = { status: 500, ignored: 'error-status-ignored', mishandled: 'error-status-mishandled' } as const;
const RATE_LIMIT = { status: 429, ignored: 'rate-limit-ignored', mishandled: 'rate-limit-mishandled' } as const;

/** Judges the error statuses, http-500 and http-429, which differ only in the status and the finding kinds. */
export function classifyServerError(observation: InjectedObservation): InjectedVerdict {
  const { attempts, response, failure } = observation;
  const { status, ignored, mishandled } = observation.kind === 'http-429' ? RATE_LIMIT : SERVER_ERROR;
  if (attempts === 0) return { verdict: 'inconclusive', findingKind: null, reason: `no call to the site got the ${status} response` };
  if (response === null) {
    return { verdict: 'inconclusive', findingKind: null, reason: `the ${status} response never reached the code, so its use could not be observed` };
  }
  if (response.bodyBeforeStatus) {
    return {
      verdict: 'status-ignored',
      findingKind: ignored,
      reason: `the code consumed the body of the ${status} response before checking res.ok or res.status`,
    };
  }
  if (failure?.kind === 'fault-escaped') {
    return {
      verdict: 'status-mishandled',
      findingKind: mishandled,
      reason: escapedReason(`the error from parsing the body of the ${status} response as JSON`, failure),
    };
  }
  if (failure?.kind === 'unattributed') {
    return { verdict: 'inconclusive', findingKind: null, reason: unattributedReason(`an error from the ${status} response`, failure) };
  }
  if (response.statusRead) {
    const checked = `the code checked the status of the ${status} response${after(attempts)}`;
    return {
      verdict: 'status-checked',
      findingKind: null,
      reason: failure === null ? `${checked} and the test passed` : `${checked}; ${notEscapedBecause(failure)}`,
    };
  }
  return {
    verdict: 'response-unused',
    findingKind: null,
    reason:
      failure === null
        ? `the code did not use the ${status} response and the test passed`
        : `the code did not use the ${status} response; ${notEscapedBecause(failure)}`,
  };
}

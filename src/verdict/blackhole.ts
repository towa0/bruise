import type { BlackHoleObservation, BlackHoleVerdict } from '../core/index.js';
import { escapedReason, notEscapedBecause, unattributedReason } from './evidence.js';

const ABORT_ERROR = 'the abort error';

function knownDeadlineMs(observation: BlackHoleObservation): number | null {
  const candidates = [observation.signalDeadlineMs, observation.socketTimeoutMs].filter(
    (value): value is number => value !== null,
  );
  return candidates.length > 0 ? Math.min(...candidates) : null;
}

function firedDeadlineMs(observation: BlackHoleObservation): number | null {
  if (observation.firedMechanism === 'signal') return observation.signalDeadlineMs;
  if (observation.firedMechanism === 'socket-timeout') return observation.socketTimeoutMs;
  return null;
}

export function hasDeadline(observation: BlackHoleObservation): boolean {
  return observation.signalAttached === true || observation.socketTimeoutMs !== null;
}

function deadlineUndeterminable(observation: BlackHoleObservation): boolean {
  return !observation.metadataCaptured || observation.signalAttached === null;
}

function requests(count: number): string {
  return count === 1 ? '1 request to the site was' : `${count} requests to the site were`;
}

function stillWorking(observation: BlackHoleObservation): string {
  return (
    `the fault window (${observation.faultWindowMs} ms) ended while the code was still working: ` +
    `${requests(observation.abortedAttempts)} aborted by its own timeout and ${observation.heldAtWindowEnd} ` +
    `${observation.heldAtWindowEnd === 1 ? 'was' : 'were'} still held; not observed`
  );
}

function classifyAborted(observation: BlackHoleObservation): BlackHoleVerdict {
  const { firedMechanism, abortKind, failure, attempts } = observation;
  const base = { firedMechanism, abortKind, deadlineMs: firedDeadlineMs(observation) };
  if (observation.heldAtWindowEnd > 0) {
    return { ...base, verdict: 'inconclusive', findingKind: null, reason: stillWorking(observation) };
  }
  if (failure === null) {
    if (observation.testOutcome === 'failed') {
      return { ...base, verdict: 'inconclusive', findingKind: null, reason: 'the test failed, but bruise recorded no error that failed it' };
    }
    const fired = abortKind === 'timeout' ? "the code's own timeout fired" : 'the code aborted the request itself';
    const times = attempts === 1 ? '' : ` on ${attempts} attempts`;
    return { ...base, verdict: 'handled-timeout', findingKind: null, reason: `${fired}${times} and the test passed` };
  }
  if (failure.kind === 'fault-escaped') {
    return { ...base, verdict: 'timeout-mishandled', findingKind: 'abort-mishandled', reason: escapedReason(ABORT_ERROR, failure) };
  }
  if (failure.kind === 'unattributed') {
    return { ...base, verdict: 'inconclusive', findingKind: null, reason: unattributedReason(ABORT_ERROR, failure) };
  }
  const retried = attempts === 1 ? '' : ` after ${attempts} attempts`;
  return {
    ...base,
    verdict: 'handled-timeout',
    findingKind: null,
    reason: `${ABORT_ERROR} did not escape${retried}; ${notEscapedBecause(failure)}`,
  };
}

function timeoutNotObserved(observation: BlackHoleObservation, deadlineMs: number | null): string {
  if (observation.abortedAttempts > 0) return stillWorking(observation);
  const window = `the fault window (${observation.faultWindowMs} ms)`;
  if (deadlineMs === null) return `the code has a timeout of its own whose length is unknown, and it did not fire within ${window}; not observed`;
  if (deadlineMs > observation.faultWindowMs) return `the code's own timeout (${deadlineMs} ms) is longer than ${window}; not observed`;
  return `the code's own timeout (${deadlineMs} ms) did not fire within ${window}; not observed`;
}

/**
 * Judges one held request. An aborted request is judged by the error that failed its test, as the faults
 * that answer at once are: only the abort error itself escaping is a finding.
 */
export function classifyBlackHole(observation: BlackHoleObservation): BlackHoleVerdict {
  if (observation.requestState === 'aborted') return classifyAborted(observation);

  const pending = { firedMechanism: null, abortKind: null };

  if (observation.deadlineHit) {
    if (hasDeadline(observation)) {
      const deadlineMs = knownDeadlineMs(observation);
      return { ...pending, verdict: 'inconclusive', findingKind: null, deadlineMs, reason: timeoutNotObserved(observation, deadlineMs) };
    }
    if (deadlineUndeterminable(observation)) {
      return {
        ...pending,
        verdict: 'inconclusive',
        findingKind: null,
        deadlineMs: null,
        reason: 'the request was still pending at the test deadline and its deadline could not be determined',
      };
    }
    return {
      ...pending,
      verdict: 'hang',
      findingKind: 'hang-no-timeout',
      deadlineMs: null,
      reason: 'the call has no timeout of its own and relies on runtime transport defaults',
    };
  }

  if (observation.testOutcome === 'failed' || observation.failure !== null) {
    return {
      ...pending,
      verdict: 'inconclusive',
      findingKind: null,
      deadlineMs: null,
      reason: 'the test failed before its deadline while the request was pending and not aborted',
    };
  }

  return {
    ...pending,
    verdict: 'detached',
    findingKind: 'fire-and-forget',
    deadlineMs: null,
    reason: 'the test passed while the request was still pending',
  };
}

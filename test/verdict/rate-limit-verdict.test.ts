import { describe, expect, it } from 'vitest';
import type { InjectedObservation } from '../../src/core/index.js';
import { classifyInjected } from '../../src/verdict/index.js';
import { failureOf } from '../helpers/failure-evidence.js';

const base: InjectedObservation = {
  kind: 'http-429',
  attempts: 1,
  errorReachedCaller: true,
  testOutcome: 'passed',
  failure: null,
  response: { statusRead: true, bodyConsumed: false, bodyBeforeStatus: false },
  jsonParsed: null,
};

describe('http-429 verdicts', () => {
  it('reports a body consumed before the status as rate-limit-ignored', () => {
    const response = { statusRead: false, bodyConsumed: true, bodyBeforeStatus: true };
    expect(classifyInjected({ ...base, response })).toEqual({
      verdict: 'status-ignored',
      findingKind: 'rate-limit-ignored',
      reason: 'the code consumed the body of the 429 response before checking res.ok or res.status',
    });
  });

  it('reports an escaped parse error as rate-limit-mishandled', () => {
    const failure = failureOf('fault-escaped', 'SyntaxError: bad body');
    expect(classifyInjected({ ...base, testOutcome: 'failed', failure })).toMatchObject({
      verdict: 'status-mishandled',
      findingKind: 'rate-limit-mishandled',
    });
  });

  it('is inconclusive on a timeout during retries', () => {
    const failure = failureOf('unattributed', 'Error: Test timed out in 5000ms.');
    expect(classifyInjected({ ...base, attempts: 5, testOutcome: 'failed', failure })).toMatchObject({
      verdict: 'inconclusive',
      findingKind: null,
    });
  });
});

import { describe, expect, it } from 'vitest';
import type { BlackHoleObservation, InjectedObservation } from '../../src/core/index.js';
import { combineSite, inconclusiveSite } from '../../src/fault-run/combine.js';
import type { TestFaultRun } from '../../src/fault-run/faulted.js';
import type { CallSite } from '../../src/fault-run/types.js';

const site: CallSite = {
  key: 'src/a.ts:3:10',
  file: 'src/a.ts',
  line: 3,
  column: 10,
  functionName: 'call',
  path: 'fetch',
  frames: [{ file: 'src/a.ts', line: 3, column: 10, functionName: 'call' }],
  reachedFrom: [],
  scopeKind: 'changed',
  prior: 0,
  reachedBy: [],
  unattributedCalls: 0,
};

const handled: BlackHoleObservation = {
  metadataCaptured: true,
  signalAttached: true,
  signalDeadlineMs: 100,
  socketTimeoutMs: null,
  requestState: 'aborted',
  firedMechanism: 'signal',
  abortKind: 'timeout',
  testOutcome: 'passed',
  failure: null,
  attempts: 1,
  abortedAttempts: 1,
  heldAtWindowEnd: 0,
  deadlineHit: false,
  faultWindowMs: 2000,
};
const ASSERTION = 'AssertionError: expected 1 to be 1.5';
const mishandled: BlackHoleObservation = {
  ...handled,
  testOutcome: 'failed',
  failure: { kind: 'fault-escaped', via: 'test', error: 'TimeoutError: The operation was aborted due to timeout', raisedAt: null },
};
const fellBack: BlackHoleObservation = {
  ...handled,
  testOutcome: 'failed',
  failure: { kind: 'raised-by-test', via: 'test', error: ASSERTION, raisedAt: null },
};
const pending: BlackHoleObservation = {
  ...handled,
  signalAttached: false,
  signalDeadlineMs: null,
  requestState: 'pending',
  firedMechanism: null,
  abortKind: null,
  abortedAttempts: 0,
};
const hang: BlackHoleObservation = { ...pending, deadlineHit: true, testOutcome: 'failed' };
const longTimeout: BlackHoleObservation = { ...hang, signalAttached: true, signalDeadlineMs: 60_000 };
const detached: BlackHoleObservation = pending;
const undecided: BlackHoleObservation = { ...pending, testOutcome: 'failed' };

let nextTest = 0;
function ran(observations: readonly BlackHoleObservation[], problem: string | null = null): TestFaultRun {
  nextTest += 1;
  return { test: { id: `t${nextTest}`, file: 'test/a.test.ts', name: `test ${nextTest}` }, observations, injected: null, problem };
}

function injected(observation: InjectedObservation | null, problem: string | null = null): TestFaultRun {
  nextTest += 1;
  return { test: { id: `t${nextTest}`, file: 'test/a.test.ts', name: `test ${nextTest}` }, observations: [], injected: observation, problem };
}

const refusedHandled: InjectedObservation = {
  kind: 'connection-refused',
  attempts: 1,
  errorReachedCaller: true,
  testOutcome: 'passed',
  failure: null,
  response: null,
  jsonParsed: null,
};
const refusedFailed: InjectedObservation = {
  ...refusedHandled,
  testOutcome: 'failed',
  failure: { kind: 'fault-escaped', via: 'test', error: 'TypeError: fetch failed', raisedAt: null },
};
const refusedCaught: InjectedObservation = {
  ...refusedHandled,
  testOutcome: 'failed',
  failure: { kind: 'raised-by-test', via: 'test', error: 'AssertionError: expected 1 to be 1.5', raisedAt: null },
};

describe('combineSite', () => {
  it.each([
    ['handled-timeout', [handled], null],
    ['timeout-mishandled', [mishandled], 'abort-mishandled'],
    ['hang', [hang], 'hang-no-timeout'],
    ['detached', [detached], 'fire-and-forget'],
    ['inconclusive', [undecided], null],
    ['inconclusive', [longTimeout], null],
  ] as const)('gives %s for a single observation of that kind', (verdict, observations, findingKind) => {
    const result = combineSite(site, [ran(observations)]);
    expect(result).toMatchObject({ site, verdict, findingKind });
    expect(result.tests[0]?.observations[0]?.verdict.verdict).toBe(verdict);
  });

  it('is handled only when every observation of every test is handled', () => {
    expect(combineSite(site, [ran([handled, handled]), ran([handled])]).verdict).toBe('handled-timeout');
  });

  it('keeps the evidence of a handled verdict that every test shares', () => {
    expect(combineSite(site, [ran([handled]), ran([handled])]).reason).toBe("the code's own timeout fired and the test passed");
    expect(combineSite(site, [ran([fellBack])]).reason).toBe(`the abort error did not escape; the test failed on its own check: ${ASSERTION}`);
  });

  it('says what each test showed when the handled evidence differs, without claiming every test passed', () => {
    const passed = ran([handled]);
    const failedOwnCheck = ran([fellBack]);
    const result = combineSite(site, [passed, failedOwnCheck]);
    expect(result).toMatchObject({
      verdict: 'handled-timeout',
      findingKind: null,
      reason: `no test saw the abort error escape; "${passed.test.name}" passed, "${failedOwnCheck.test.name}" failed its own check`,
    });
  });

  it('reports the most severe finding across tests', () => {
    expect(combineSite(site, [ran([handled]), ran([detached]), ran([mishandled])]).verdict).toBe('timeout-mishandled');
    expect(combineSite(site, [ran([detached]), ran([longTimeout]), ran([hang])]).verdict).toBe('hang');
  });

  it('keeps a finding when another test produced nothing usable', () => {
    const result = combineSite(site, [ran([], 'the test did not run under the fault'), ran([hang])]);
    expect(result.verdict).toBe('hang');
    expect(result.tests[0]?.problem).toBe('the test did not run under the fault');
  });

  it('is inconclusive, not handled, when one test has no observation', () => {
    const result = combineSite(site, [
      ran([handled]),
      ran([], 'the test did not reach the call site under the fault'),
    ]);
    expect(result).toMatchObject({
      verdict: 'inconclusive',
      findingKind: null,
      reason: 'the test did not reach the call site under the fault',
    });
  });

  it('is inconclusive, not handled, when the test process died mid-test', () => {
    const result = combineSite(site, [
      ran([handled]),
      ran([], 'the test process ended before the test body finished'),
    ]);
    expect(result.verdict).toBe('inconclusive');
    expect(result.reason).toBe('the test process ended before the test body finished');
  });

  it('is inconclusive, not handled, when an observation could not be classified', () => {
    expect(combineSite(site, [ran([handled, undecided])]).verdict).toBe('inconclusive');
  });

  it('is inconclusive when a test ran but observed nothing, or no test ran', () => {
    expect(combineSite(site, [ran([])]).verdict).toBe('inconclusive');
    expect(combineSite(site, [])).toMatchObject({
      verdict: 'inconclusive',
      reason: 'no test produced an observation for this site',
    });
  });

  it('builds an inconclusive result for a site that was never faulted', () => {
    expect(inconclusiveSite(site, 'why')).toEqual({
      site,
      kind: 'blackhole',
      verdict: 'inconclusive',
      findingKind: null,
      reason: 'why',
      tests: [],
    });
  });
});

describe('combineSite for a fault that answers at once', () => {
  it('marks every result with its fault kind', () => {
    expect(combineSite(site, [ran([handled])]).kind).toBe('blackhole');
    expect(combineSite(site, [injected(refusedHandled)], 'connection-refused').kind).toBe('connection-refused');
    expect(inconclusiveSite(site, 'why', 'connection-refused').kind).toBe('connection-refused');
  });

  it('is handled when every test handled the fault, saying what each test showed', () => {
    const passed = injected(refusedHandled);
    const failedOwnCheck = injected(refusedCaught);
    const threw = injected({
      ...refusedHandled,
      testOutcome: 'failed',
      failure: { kind: 'raised-by-project', via: 'test', error: 'Error: rate request failed', raisedAt: 'src/a.ts:7' },
    });
    const result = combineSite(site, [passed, failedOwnCheck, threw], 'connection-refused');
    expect(result).toMatchObject({
      verdict: 'refusal-handled',
      findingKind: null,
      reason:
        "no test saw the refused connection's error escape; " +
        `"${passed.test.name}" passed, "${failedOwnCheck.test.name}" failed its own check, ` +
        `"${threw.test.name}" failed on the code's own error raised at src/a.ts:7`,
    });
    expect(result.tests[0]?.injected?.verdict.verdict).toBe('refusal-handled');
  });

  it('keeps the evidence of a handled verdict that every test shares', () => {
    const result = combineSite(site, [injected(refusedCaught)], 'connection-refused');
    expect(result.reason).toBe('the refused connection did not escape; the test failed on its own check: AssertionError: expected 1 to be 1.5');
  });

  it("reports a finding when any test mishandled it, with that test's reason", () => {
    const result = combineSite(site, [injected(refusedHandled), injected(refusedFailed)], 'connection-refused');
    expect(result).toMatchObject({
      verdict: 'refusal-mishandled',
      findingKind: 'refusal-mishandled',
      reason: "the refused connection's error escaped the code and failed the test: TypeError: fetch failed",
    });
  });

  it('keeps a finding when another test produced nothing usable', () => {
    const result = combineSite(site, [injected(null, 'the test did not run under the fault'), injected(refusedFailed)], 'connection-refused');
    expect(result.findingKind).toBe('refusal-mishandled');
  });

  it('is inconclusive, not handled, when one test has a problem', () => {
    const result = combineSite(
      site,
      [injected(refusedHandled), injected(null, 'the test process ended before the test body finished')],
      'connection-refused',
    );
    expect(result).toMatchObject({ verdict: 'inconclusive', reason: 'the test process ended before the test body finished' });
  });

  it('is inconclusive when no test produced an observation', () => {
    expect(combineSite(site, [], 'connection-refused')).toMatchObject({
      verdict: 'inconclusive',
      reason: 'no test produced an observation for this site',
    });
    expect(combineSite(site, [injected(null)], 'connection-refused').verdict).toBe('inconclusive');
  });
});

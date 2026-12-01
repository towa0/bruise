import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { constructedInProject, traceFailure } from '../../src/fault-recon/failure.js';

const ROOT = path.resolve('/work/app');
const at = (file: string, line: number, column = 15) => `${path.join(ROOT, file)}:${line}:${column}`;

function withStack<T extends Error>(error: T, frames: readonly string[]): T {
  error.stack = [`${error.name}: ${error.message}`, ...frames.map((frame) => `    at ${frame}`)].join('\n');
  return error;
}

function faults(...errors: object[]): (value: object) => boolean {
  const own = new Set(errors);
  return (value) => own.has(value);
}

const CALLER = `async fetchProfile (${at('src/clients/profile.ts', 7)})`;
const TEST_FRAME = `async Object.<anonymous> (${at('test/profile.test.ts', 12)})`;

/** One fault error per kind, built the way the runtime or the injector builds it, with a project frame in its own stack. */
const KINDS: readonly (readonly [string, () => Error])[] = [
  [
    'connection-refused',
    () => Object.assign(withStack(new Error('connect ECONNREFUSED 127.0.0.1:443'), [CALLER, TEST_FRAME]), { code: 'ECONNREFUSED' }),
  ],
  ['malformed-json', () => withStack(new SyntaxError('Unexpected end of JSON input'), ['JSON.parse (<anonymous>)', CALLER, TEST_FRAME])],
  ['http-500 parse', () => withStack(new SyntaxError('Unexpected token \'I\', "Internal S"... is not valid JSON'), ['JSON.parse (<anonymous>)', CALLER])],
  ['abort', () => withStack(new DOMException('The operation was aborted due to timeout', 'TimeoutError') as unknown as Error, [CALLER])],
];

describe('tracing a failure to the fault', () => {
  describe.each(KINDS)('for %s', (_kind, make) => {
    it('calls the fault its own error escaped when that error is what failed the test, whatever frames its stack holds', () => {
      const fault = make();
      const traced = traceFailure(fault, 'test', ROOT, faults(fault));
      expect(traced.evidence).toMatchObject({ kind: 'fault-escaped', raisedAt: null });
      expect(traced.faultError).toBe(fault);
    });

    it('calls it escaped through a runtime wrapper built in node internals, with the project call only as an async frame', () => {
      const fault = make();
      const wrapper = withStack(new TypeError('fetch failed', { cause: fault }), ['node:internal/deps/undici/undici:15456:13', CALLER, TEST_FRAME]);
      const traced = traceFailure(wrapper, 'test', ROOT, faults(fault));
      expect(traced.evidence).toEqual({ kind: 'fault-escaped', via: 'test', error: 'TypeError: fetch failed', raisedAt: null });
      expect(traced.faultError).toBe(fault);
    });

    it('calls it escaped through a wrapper with no frames at all', () => {
      const fault = make();
      const wrapper = withStack(new TypeError('fetch failed', { cause: fault }), []);
      expect(traceFailure(wrapper, 'unhandled', ROOT, faults(fault)).evidence).toMatchObject({ kind: 'fault-escaped', via: 'unhandled' });
    });

    it('calls it escaped through a wrapper whose stack starts with an async frame', () => {
      const fault = make();
      const wrapper = withStack(new TypeError('fetch failed', { cause: fault }), [CALLER, TEST_FRAME]);
      expect(traceFailure(wrapper, 'test', ROOT, faults(fault)).evidence.kind).toBe('fault-escaped');
    });

    it('calls it escaped through a wrapper a dependency built', () => {
      const fault = make();
      const wrapper = withStack(new Error('request failed', { cause: fault }), [`wrap (${at('node_modules/client/index.js', 40)})`, CALLER]);
      expect(traceFailure(wrapper, 'test', ROOT, faults(fault)).evidence.kind).toBe('fault-escaped');
    });

    it('still credits the project with an error it raised itself around the fault', () => {
      const fault = make();
      const wrapper = withStack(new Error('no price', { cause: fault }), [`fetchProfile (${at('src/clients/profile.ts', 9, 11)})`, TEST_FRAME]);
      expect(traceFailure(wrapper, 'test', ROOT, faults(fault)).evidence).toEqual({
        kind: 'raised-by-project',
        via: 'test',
        error: 'Error: no price',
        raisedAt: 'src/clients/profile.ts:9',
      });
    });

    it('credits the project when its own error wraps a runtime wrapper of the fault', () => {
      const fault = make();
      const inner = withStack(new TypeError('fetch failed', { cause: fault }), ['node:internal/deps/undici/undici:15456:13', CALLER]);
      const outer = withStack(new Error('no price', { cause: inner }), [`fetchProfile (${at('src/clients/profile.ts', 11, 11)})`]);
      expect(traceFailure(outer, 'test', ROOT, faults(fault)).evidence).toMatchObject({ kind: 'raised-by-project', raisedAt: 'src/clients/profile.ts:11' });
    });

    it('credits the test with an error it raised itself around the fault', () => {
      const fault = make();
      const wrapper = withStack(new Error('rethrown', { cause: fault }), [`helper (${at('test/profile.test.ts', 20)})`]);
      expect(traceFailure(wrapper, 'test', ROOT, faults(fault)).evidence.kind).toBe('raised-by-test');
    });
  });

  it('keeps judging an error that does not lead to the fault by the first file frame of its stack', () => {
    const fault = new Error('connect ECONNREFUSED 127.0.0.1:443');
    const unrelated = withStack(new SyntaxError('Unexpected token'), ['JSON.parse (<anonymous>)', `readConfig (${at('src/config.ts', 4)})`]);
    expect(traceFailure(unrelated, 'test', ROOT, faults(fault)).evidence).toMatchObject({ kind: 'raised-by-project', raisedAt: 'src/config.ts:4' });
    const assertion = Object.assign(new Error('expected 1 to be 2'), { name: 'AssertionError' });
    expect(traceFailure(assertion, 'test', ROOT, faults(fault)).evidence.kind).toBe('raised-by-test');
    const runtime = withStack(new Error('Test timed out in 5000ms.'), ['node:internal/timers:581:17']);
    expect(traceFailure(runtime, 'test', ROOT, faults(fault)).evidence.kind).toBe('unattributed');
  });
});

describe('where an error was constructed', () => {
  it('is the project only when the innermost frame of its own stack is a project source file', () => {
    expect(constructedInProject(withStack(new Error('mine'), [`fetchProfile (${at('src/clients/profile.ts', 9)})`]), ROOT)).toBe(true);
    expect(constructedInProject(withStack(new Error('socket hang up'), ['node:_http_client:530:9', CALLER]), ROOT)).toBe(false);
    expect(constructedInProject(withStack(new Error('socket hang up'), [CALLER]), ROOT)).toBe(false);
    expect(constructedInProject(withStack(new Error('dep'), [`x (${at('node_modules/a/b.js', 1)})`]), ROOT)).toBe(false);
    expect(constructedInProject(withStack(new Error('test'), [`x (${at('test/a.test.ts', 1)})`]), ROOT)).toBe(false);
    expect(constructedInProject(withStack(new Error('none'), []), ROOT)).toBe(false);
  });
});

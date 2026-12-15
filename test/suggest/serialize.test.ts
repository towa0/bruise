import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { compareRuns, judgeProbe, SERIALIZER_SOURCE, type RawRecord } from '../../src/suggest/serialize.js';
import type { ProbedCandidate, ProbeOutcome } from '../../src/suggest/types.js';

type Record = (call: () => unknown) => Promise<RawRecord>;

const record = vm.runInThisContext(`(() => {${SERIALIZER_SOURCE}\nreturn bruiseRecord;})()`) as Record;

describe('what a call is recorded as', () => {
  it.each<[string, unknown, RawRecord]>([
    ['a number', 12.5, { json: 12.5 }],
    ['a string', 'a', { json: 'a' }],
    ['a boolean', false, { json: false }],
    ['null', null, { json: null }],
    ['an array of values', [1, 'a', null, [2]], { json: [1, 'a', null, [2]] }],
    ['a plain object', { a: 1, b: { c: [true] } }, { json: { a: 1, b: { c: [true] } } }],
    ['an object without a prototype', Object.assign(Object.create(null) as object, { a: 1 }), { json: { a: 1 } }],
    ['zero', 0, { json: 0 }],
  ])('keeps %s', async (_label, value, expected) => {
    expect(await record(() => value)).toEqual(expected);
  });

  it.each<[string, unknown, string]>([
    ['undefined', undefined, 'output-void'],
    ['NaN', Number.NaN, 'output-nan'],
    ['Infinity', Number.POSITIVE_INFINITY, 'output-infinity'],
    ['negative Infinity', Number.NEGATIVE_INFINITY, 'output-infinity'],
    ['negative zero', -0, 'output-negative-zero'],
    ['a bigint', 3n, 'output-bigint'],
    ['a Date', new Date(0), 'output-date'],
    ['a class instance', new (class Box {})(), 'output-instance'],
    ['a Map', new Map(), 'output-instance'],
    ['a symbol', Symbol('s'), 'output-instance'],
    ['a function', () => 1, 'output-function'],
    ['undefined inside an object', { a: undefined }, 'output-void'],
    ['a hole in an array', [1, , 3], 'output-void'],
    ['NaN inside an array', [1, Number.NaN], 'output-nan'],
  ])('refuses %s', async (_label, value, reason) => {
    expect(await record(() => value)).toEqual({ refused: reason });
  });

  it('records an awaited promise by what it resolves to', async () => {
    expect(await record(() => Promise.resolve({ a: 1 }))).toEqual({ json: { a: 1 } });
  });

  it('records what is thrown as its name and message, for an Error, a subclass and a non-error', async () => {
    expect(
      await record(() => {
        throw new RangeError('too big');
      }),
    ).toEqual({ throws: 'throws RangeError: too big' });
    expect(await record(() => Promise.reject(new Error('later')))).toEqual({ throws: 'throws Error: later' });
    expect(
      await record(() => {
        // eslint-disable-next-line @typescript-eslint/only-throw-error
        throw 'plain';
      }),
    ).toEqual({ throws: 'throws string: plain' });
  });
});

describe('comparing two runs', () => {
  const same: RawRecord[] = [{ json: 1 }, { throws: 'throws Error: x' }, { refused: 'output-nan' }];

  it('keeps what both runs recorded identically, thrown errors and refusals included', () => {
    expect(compareRuns(same, same)).toEqual([
      { kind: 'value', json: 1 },
      { kind: 'throws', text: 'throws Error: x' },
      { kind: 'refused', reason: 'output-nan' },
    ]);
  });

  it('marks a candidate whose outputs differ between the runs, which is how a clock or random output shows', () => {
    const first: RawRecord[] = [{ json: 1_700_000_000_001 }, { json: 'a' }];
    const second: RawRecord[] = [{ json: 1_700_000_000_002 }, { json: 'a' }];
    expect(compareRuns(first, second)).toEqual([{ kind: 'differs' }, { kind: 'value', json: 'a' }]);
  });

  it('marks a candidate the second run did not record', () => {
    expect(compareRuns([{ json: 1 }], [])).toEqual([{ kind: 'differs' }]);
  });
});

describe('judging a probe', () => {
  const probed = (...outcomes: ProbeOutcome[]): ProbedCandidate[] => outcomes.map((outcome) => ({ candidate: { args: [], source: 'default', rank: 3 }, outcome }));

  it('keeps the usable candidates when any output can be pinned', () => {
    const result = judgeProbe(probed({ kind: 'value', json: 1 }, { kind: 'differs' }, { kind: 'throws', text: 'throws Error: x' }));
    expect(result).toMatchObject({ usable: [{ outcome: { kind: 'value' } }, { outcome: { kind: 'throws' } }] });
  });

  it('refuses a function that throws on every candidate', () => {
    expect(judgeProbe(probed({ kind: 'throws', text: 'throws Error: x' }, { kind: 'throws', text: 'throws Error: y' }))).toEqual({ refused: 'output-always-throws' });
  });

  it('refuses a function whose outputs differ between probes when nothing else is usable', () => {
    expect(judgeProbe(probed({ kind: 'differs' }, { kind: 'throws', text: 'throws Error: x' }))).toEqual({ refused: 'output-differs' });
  });

  it('names the refusal of an output that cannot be pinned', () => {
    expect(judgeProbe(probed({ kind: 'refused', reason: 'output-void' }, { kind: 'refused', reason: 'output-nan' }))).toEqual({ refused: 'output-void' });
  });
});

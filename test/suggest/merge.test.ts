import { describe, expect, it } from 'vitest';
import { mergeSuggestions, type Suggestion } from '../../src/suggest/index.js';

const entry = (overrides: Partial<Suggestion>): Suggestion => ({
  groupId: 'g1',
  status: 'verified',
  mutantIds: ['m1'],
  file: 'src/a.ts',
  testName: 'total returns 3',
  applyTo: 'test/a.bruise.test.ts',
  reason: null,
  detail: null,
  ...overrides,
});

const rejected = (overrides: Partial<Suggestion>): Suggestion =>
  entry({ status: 'rejected', testName: null, applyTo: null, reason: 'passes on mutant', ...overrides });

describe('merging the suggestions of a run', () => {
  it('lists the mutants of one group, status and reason once', () => {
    expect(mergeSuggestions([rejected({ mutantIds: ['m1'] }), rejected({ mutantIds: ['m2'] })])).toEqual([rejected({ mutantIds: ['m1', 'm2'] })]);
  });

  it('folds what a verified group could not kill into its test, so the group appears once', () => {
    const merged = mergeSuggestions([
      rejected({ mutantIds: ['m3', 'm4'], detail: null }),
      entry({ mutantIds: ['m1', 'm2'] }),
    ]);
    expect(merged).toEqual([entry({ mutantIds: ['m1', 'm2'], notKilled: [{ mutantIds: ['m3', 'm4'], status: 'rejected', reason: 'passes on mutant', detail: null }] })]);
  });

  it('keeps every reason a verified group has for its other mutants, refused and not attempted included', () => {
    const merged = mergeSuggestions([
      entry({ mutantIds: ['m1'] }),
      rejected({ mutantIds: ['m2'] }),
      entry({ status: 'refused', testName: null, applyTo: null, mutantIds: ['m3'], reason: 'the code calls fetch or http' }),
      entry({ status: 'not-attempted', testName: null, applyTo: null, mutantIds: ['m4'], reason: 'budget' }),
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.notKilled?.map(({ mutantIds, status, reason }) => [mutantIds, status, reason])).toEqual([
      [['m2'], 'rejected', 'passes on mutant'],
      [['m3'], 'refused', 'the code calls fetch or http'],
      [['m4'], 'not-attempted', 'budget'],
    ]);
  });

  it('puts them on the first test of a group that has several', () => {
    const merged = mergeSuggestions([
      entry({ mutantIds: ['m1'], testName: 'first' }),
      entry({ mutantIds: ['m2'], testName: 'second' }),
      rejected({ mutantIds: ['m3'] }),
    ]);
    expect(merged.map((item) => [item.testName, item.notKilled?.length ?? 0])).toEqual([
      ['first', 1],
      ['second', 0],
    ]);
  });

  it('leaves a group without a verified test as it is, and another group alone', () => {
    const merged = mergeSuggestions([entry({ groupId: 'g1' }), rejected({ groupId: 'g2', mutantIds: ['m9'] })]);
    expect(merged).toEqual([entry({ groupId: 'g1' }), rejected({ groupId: 'g2', mutantIds: ['m9'] })]);
  });
});

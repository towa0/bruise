import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boundaries, defaults, existingCalls, generateCandidates, MAX_CANDIDATES } from '../../src/suggest/candidates/index.js';
import { checkEligibility } from '../../src/suggest/eligibility.js';
import { fits } from '../../src/suggest/domains.js';
import type { Candidate, CandidateContext, CandidateGenerator } from '../../src/suggest/types.js';
import { createTestProject, type TestProject } from './project.js';

const SOURCE = [
  'const FREE_AT = 120;',
  '',
  'export function shipping(total: number): number {',
  '  return total >= FREE_AT ? 0 : 5;',
  '}',
  '',
  'export function band(total: number, express: boolean): string {',
  "  return express && total > 50 ? 'fast' : 'slow';",
  '}',
  '',
  'export function refundable(charge: { amount: number; refunded: number }, requested: number): number {',
  '  const remaining = charge.amount - charge.refunded;',
  '  if (requested > remaining) {',
  '    return remaining;',
  '  }',
  '  return requested;',
  '}',
  '',
  'export function share(weight: number): number {',
  '  return weight > 0.5 ? 1 : 0;',
  '}',
  '',
  'export function worthWaiting(saving: number, waitHours: number): boolean {',
  '  return saving / waitHours >= 0.2;',
  '}',
  '',
  'export function label(name: string, tags: string[], size?: number): string {',
  "  return name === 'x' && tags.length > 2 ? 'many' : 'few';",
  '}',
  '',
].join('\n');

const TESTS = [
  "import { expect, it } from 'vitest';",
  "import { band, refundable, shipping, worthWaiting } from '../src/pricing.js';",
  '',
  "it('prices', () => {",
  '  expect(worthWaiting(3, 2)).toBe(true);',
  '  expect(shipping(50)).toBe(5);',
  '  expect(shipping(250)).toBe(0);',
  "  expect(band(10, true)).toBe('slow');",
  '  expect(refundable({ amount: 100, refunded: 30 }, 20)).toBe(20);',
  '  const dynamic = Number(process.argv[2]);',
  '  expect(shipping(dynamic)).toBe(5);',
  '});',
  '',
].join('\n');

let created: TestProject;

beforeAll(() => {
  created = createTestProject({ 'src/pricing.ts': SOURCE, 'test/pricing.test.ts': TESTS });
}, 60_000);

afterAll(() => created.cleanup());

function contextFor(snippet: string): CandidateContext {
  const mutant = created.site('src/pricing.ts', snippet);
  const result = checkEligibility(created.project, mutant);
  if (!('fn' in result)) throw new Error(`not eligible: ${result.refused}`);
  return { fn: result.fn, mutant, program: created.project.program, root: created.project.root, known: [] };
}

const argsOf = (candidates: readonly Candidate[]): unknown[] => candidates.map(({ args }) => args);

describe('literal arguments the existing tests already pass', () => {
  it('finds every call with literal arguments and skips one with a computed argument', () => {
    const found = existingCalls.generate(contextFor('total >= FREE_AT'));
    expect(found).toEqual([
      { args: [50], source: 'existing-call', rank: 0 },
      { args: [250], source: 'existing-call', rank: 0 },
    ]);
  });

  it('reads object literals and booleans', () => {
    expect(argsOf(existingCalls.generate(contextFor('express && total > 50')))).toEqual([[10, true]]);
    expect(argsOf(existingCalls.generate(contextFor('requested > remaining')))).toEqual([[{ amount: 100, refunded: 30 }, 20]]);
  });

  it('finds nothing for a function no test calls', () => {
    expect(existingCalls.generate(contextFor('weight > 0.5'))).toEqual([]);
  });
});

describe('boundary values from the mutated expression', () => {
  it('puts the constant, and the values either side of it, where the expression reads it, tracing a named constant', () => {
    const context = contextFor('total >= FREE_AT');
    const found = boundaries.generate({ ...context, known: existingCalls.generate(context) }).filter(({ rank }) => rank === 1);
    expect(argsOf(found)).toEqual(expect.arrayContaining([[119], [120], [121]]));
    expect(found.every(({ source }) => source === 'boundary')).toBe(true);
  });

  it('maps the constant onto the parameter it flows from when there are several', () => {
    const context = contextFor('express && total > 50');
    const found = boundaries.generate({ ...context, known: existingCalls.generate(context) }).filter(({ rank }) => rank === 1);
    expect(argsOf(found)).toEqual(expect.arrayContaining([[49, true], [50, true], [51, true]]));
    expect(argsOf(found).every((args) => (args as unknown[])[1] === true)).toBe(true);
  });

  it('uses 0.01 either side of a float', () => {
    const found = boundaries.generate(contextFor('weight > 0.5')).filter(({ rank }) => rank === 1);
    expect(argsOf(found)).toEqual(expect.arrayContaining([[0.49], [0.5], [0.51]]));
  });

  it('varies the numbers of the existing arguments toward a boundary no constant names, including the difference of two of them', () => {
    const context = contextFor('requested > remaining');
    const found = boundaries.generate({ ...context, known: existingCalls.generate(context) });
    expect(argsOf(found)).toEqual(expect.arrayContaining([[{ amount: 100, refunded: 30 }, 69], [{ amount: 100, refunded: 30 }, 70], [{ amount: 100, refunded: 30 }, 71]]));
    expect(found.every(({ rank }) => rank === 2)).toBe(true);
  });

  it('solves for the value that lands the expression exactly on its constant, given the other existing arguments', () => {
    const context = contextFor('saving / waitHours >= 0.2');
    const found = boundaries.generate({ ...context, known: existingCalls.generate(context) });
    expect(found.filter(({ rank }) => rank === 1.5).map(({ args }) => args)).toEqual(expect.arrayContaining([[0.4, 2], [10, 2], [3, 0.6], [3, 15]]));
    const list = generateCandidates(context);
    expect(list.map(({ args }) => args)).toEqual(expect.arrayContaining([[0.4, 2]]));
    expect(list.findIndex(({ rank }) => rank === 1.5)).toBeLessThan(list.findIndex(({ rank }) => rank === 2));
  });

  it('puts a string constant, and strings either side of it, where the expression reads it', () => {
    const found = boundaries.generate(contextFor("name === 'x'")).filter(({ rank }) => rank === 1);
    expect(argsOf(found)).toEqual(expect.arrayContaining([['x', [], 0], ['', [], 0], ['xx', [], 0]]));
  });

  it('adds zero, a negative number, an empty string and an empty array where the type allows', () => {
    const found = argsOf(boundaries.generate(contextFor('weight > 0.5')));
    expect(found).toEqual(expect.arrayContaining([[0], [-1]]));
    const strings = argsOf(boundaries.generate(contextFor("name === 'x'")));
    expect(strings).toEqual(expect.arrayContaining([['', [], 0], ['', [], -1]]));
  });

  it('only passes values that fit the parameter types', () => {
    const context = contextFor('requested > remaining');
    for (const candidate of generateCandidates({ fn: context.fn, mutant: context.mutant, program: context.program, root: context.root })) {
      expect(context.fn.params.every((param, index) => fits(param.domain, candidate.args[index]))).toBe(true);
    }
  });
});

describe('type defaults', () => {
  it('start from the plainest arguments and vary one parameter at a time', () => {
    const found = defaults.generate(contextFor('express && total > 50'));
    expect(argsOf(found)).toEqual([[0, true], [1, true], [-1, true], [0, false]]);
    expect(found.every(({ source, rank }) => source === 'default' && rank === 3)).toBe(true);
  });

  it('omits an optional parameter as one of the variants', () => {
    const found = argsOf(defaults.generate(contextFor("name === 'x'")));
    expect(found).toContainEqual(['', [], 0]);
    expect(found).toContainEqual(['', [], undefined]);
  });
});

describe('the candidate list', () => {
  const base = (): Omit<CandidateContext, 'known'> => {
    const { fn, mutant, program, root } = contextFor('requested > remaining');
    return { fn, mutant, program, root };
  };

  it('tries existing calls first, then traced boundaries, then other boundaries, then defaults, without repeats', () => {
    const list = generateCandidates(base());
    const ranks = list.map(({ rank }) => rank);
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
    expect(ranks[0]).toBe(0);
    expect(new Set(list.map((candidate) => JSON.stringify(candidate.args))).size).toBe(list.length);
  });

  it('holds at most 24 candidates', () => {
    expect(generateCandidates(base()).length).toBeLessThanOrEqual(MAX_CANDIDATES);
    expect(generateCandidates(base())).toHaveLength(MAX_CANDIDATES);
  });

  it('is the same list for the same seed and for no seed, and orders equal-rank candidates differently for other seeds', () => {
    const lists = [undefined, 1, 2, 3, 4].map((seed) => JSON.stringify(generateCandidates(base(), seed)));
    expect(JSON.stringify(generateCandidates(base()))).toBe(lists[0]);
    expect(JSON.stringify(generateCandidates(base(), 3))).toBe(lists[3]);
    expect(new Set(lists).size).toBeGreaterThan(1);
  });

  it('takes another generator without a change to the pipeline', () => {
    const fixed: CandidateGenerator = { source: 'default', generate: () => [{ args: [{ amount: 1, refunded: 0 }, 1], source: 'default', rank: 0 }] };
    expect(argsOf(generateCandidates(base(), undefined, [fixed]))).toEqual([[{ amount: 1, refunded: 0 }, 1]]);
  });
});

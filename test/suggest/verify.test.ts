import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestProject, type TestProject } from './project.js';
import { removeTree, startBudget, type MutantStatus } from '../../src/core/index.js';
import { spanPattern, type SpanMutant } from '../../src/stryker-adapter/spans.js';
import { estimateSuggestMs, SUGGEST_LIMITS } from '../../src/suggest/budget.js';
import type { TestStyle } from '../../src/suggest/style.js';
import type { TargetFunction } from '../../src/suggest/types.js';
import { greedyCover, verifyFile, type VerifyFunction, type VerifyRequest, type VerifyTools } from '../../src/suggest/verify.js';

const STYLE: TestStyle = { testFn: 'it', describe: true, quote: "'", semicolons: true, indent: '  ', importExtension: '.js', globals: false, aliases: [], applyToDir: 'test' };
const FN = { file: 'src/a.ts', name: 'f', isDefaultExport: false, isAsync: false, params: [{ name: 'n', optional: false, domain: { kind: 'number' } }] } as unknown as TargetFunction;

const mutant = (id: string, column: number): VerifyFunction['mutants'][number] => ({
  groupId: 'g1',
  mutant: { id, file: 'src/a.ts', start: { line: 1, column }, end: { line: 1, column: column + 3 }, mutatorName: 'EqualityOperator', replacement: id },
});

const probed = (input: number): VerifyFunction['cases'][number] => ({
  candidate: { args: [input], source: 'boundary', rank: 1 },
  outcome: { kind: 'value', json: input * 2 },
});

const dirs: string[] = [];
afterAll(() => dirs.forEach(removeTree));

interface Behaviour {
  /** Inputs that kill each mutant, by mutant id. */
  readonly kills: Readonly<Record<string, readonly number[]>>;
  /** The status Stryker gives a mutant no test kills. */
  readonly unkilled?: MutantStatus;
  /** What joins the describe title to the test name in the names Stryker gives: " > " with Vitest 5, a space with Vitest 4. */
  readonly separator?: string;
  /** Whether the test of an input passes in the nth plain run, counted from 1. */
  passes?(input: number, run: number): boolean;
  typeError?(input: number): boolean;
}

function inputOf(name: string): number {
  const candidate = /^bruise candidate (\d+)$/.exec(name);
  if (candidate !== null) return [1, 2, 3][Number(candidate[1])] as number;
  return Number(/ is (-?\d+)/.exec(name)?.[1]);
}

function request(behaviour: Behaviour, overrides: Partial<VerifyRequest> = {}): VerifyRequest {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bruise-verify-test-'));
  dirs.push(dir);
  const testFile = path.join(dir, 'test/a.bruise.test.ts');
  const names = (): string[] => [...fs.readFileSync(testFile, 'utf8').matchAll(/it\('(.*)', \(\) =>/g)].map((match) => match[1] as string);
  let runs = 0;
  const mutants = [mutant('m1', 1), mutant('m2', 10)];
  const tools: VerifyTools = {
    runTestFile() {
      runs += 1;
      const tests = names().map((name) => ({ name, passed: behaviour.passes?.(inputOf(name), runs) ?? true, message: 'expected something else' }));
      return Promise.resolve({ timedOut: false, output: '', file: { message: '', tests } });
    },
    runSpans(sites) {
      const results = sites.map((site): SpanMutant => {
        // Stryker names a test with the describe blocks around it.
        const killedBy = names()
          .filter((name) => behaviour.kills[site.replacement]?.includes(inputOf(name)))
          .map((name) => (STYLE.describe ? `${FN.name}${behaviour.separator ?? ' > '}${name}` : name));
        return { ...site, status: killedBy.length > 0 ? 'Killed' : (behaviour.unkilled ?? 'Survived'), killedBy };
      });
      return Promise.resolve({ outcome: 'completed' as const, error: null, mutants: results });
    },
    typecheck() {
      const lines = fs.readFileSync(testFile, 'utf8').split('\n');
      return lines.flatMap((line, index) => {
        const call = /expect\(f\((-?\d+)\)\)/.exec(line);
        return call !== null && behaviour.typeError?.(Number(call[1])) === true ? [{ line: index + 1, message: 'wrong type' }] : [];
      });
    },
  };
  return {
    workspace: { root: dir, targetRoot: dir, dispose: () => undefined },
    style: STYLE,
    applyTo: 'test/a.bruise.test.ts',
    sourceFile: 'src/a.ts',
    functions: [{ fn: FN, mutants, cases: [probed(1), probed(2), probed(3)] }],
    budget: startBudget(60_000, () => 0),
    tools,
    ...overrides,
  };
}

describe('verification of one source file', () => {
  it('keeps the fewest tests that kill the most mutants and proves the bytes it returns', async () => {
    const result = await verifyFile(request({ kills: { m1: [1, 2], m2: [2, 3] } }));
    expect(result.verified).toEqual([{ groupId: 'g1', testName: 'returns 4 when n is 2', mutantIds: ['m1', 'm2'] }]);
    expect(result.unproven).toEqual([]);
    expect(result.text).toContain('expect(f(2)).toBe(4);');
    expect(result.text).not.toContain('bruise candidate');
  });

  it('finds the tests that killed a mutant whether Stryker joins the describe title with " > " or with a space', async () => {
    for (const separator of [' > ', ' ']) {
      const result = await verifyFile(request({ kills: { m1: [1, 2], m2: [2, 3] }, separator }));
      expect(result.verified).toEqual([{ groupId: 'g1', testName: 'returns 4 when n is 2', mutantIds: ['m1', 'm2'] }]);
    }
  });

  it('rejects a mutant no candidate tells apart, and verifies the other one', async () => {
    const result = await verifyFile(request({ kills: { m1: [1] } }));
    expect(result.verified.map((test) => test.mutantIds)).toEqual([['m1']]);
    expect(result.unproven).toMatchObject([{ status: 'rejected', reason: 'passes-on-mutant', mutantIds: ['m2'] }]);
  });

  it.each([
    ['Timeout', 'timeout'],
    ['RuntimeError', 'runtime-error'],
    ['CompileError', 'type-error'],
  ] as const)('names a mutant that ends as %s', async (status, reason) => {
    const result = await verifyFile(request({ kills: {}, unkilled: status }));
    expect(result.unproven).toMatchObject([{ reason, mutantIds: ['m1', 'm2'] }]);
    expect(result.text).toBeNull();
  });

  it('rejects a test that fails on the original code', async () => {
    const result = await verifyFile(request({ kills: { m1: [1], m2: [1] }, passes: () => false }));
    expect(result.unproven).toMatchObject([{ reason: 'fails-on-original', mutantIds: ['m1', 'm2'] }]);
    expect(result.text).toBeNull();
  });

  it('calls a test that passes once and fails once flaky, and takes another candidate', async () => {
    // Run 1 is the candidate file; runs 2 and 3 confirm the chosen bytes.
    const result = await verifyFile(request({ kills: { m1: [1, 2], m2: [1, 2] }, passes: (input, run) => !(input === 1 && run === 3) }));
    expect(result.verified).toEqual([{ groupId: 'g1', testName: 'returns 4 when n is 2', mutantIds: ['m1', 'm2'] }]);
    expect(result.text).not.toContain('f(1)');
  });

  it('gives up after a second confirmation fails', async () => {
    const result = await verifyFile(request({ kills: { m1: [1, 2], m2: [1, 2] }, passes: (_input, run) => run === 1 || run % 2 === 0 }));
    expect(result.verified).toEqual([]);
    expect(result.unproven).toMatchObject([{ reason: 'flaky', mutantIds: ['m1', 'm2'] }]);
  });

  it('drops a test that does not type-check', async () => {
    const result = await verifyFile(request({ kills: { m1: [1], m2: [1] }, typeError: () => true }));
    expect(result.unproven).toMatchObject([{ reason: 'type-error', detail: 'wrong type' }]);
  });

  it('marks what is left when the slice runs out as not attempted', async () => {
    const result = await verifyFile(request({ kills: { m1: [1] } }, { budget: startBudget(0, () => 0) }));
    expect(result.unproven).toMatchObject([{ status: 'not-attempted', reason: 'budget', mutantIds: ['m1', 'm2'] }]);
  });

  it('removes its test file from the copy', async () => {
    const verification = request({ kills: { m1: [1] } });
    await verifyFile(verification);
    expect(fs.existsSync(path.join(verification.workspace.targetRoot, verification.applyTo))).toBe(false);
  });
});

const second = { ...FN, name: 'g' } as TargetFunction;
/** Each plain run, Stryker run and type check takes this long on the manual clock. */
const STEP_MS = 10;

/** Two functions of one file, verified against a clock that only the fake tools move. */
function twoFunctions(behaviour: Behaviour, budgetMs: number): VerifyRequest {
  let clock = 0;
  const base = request(behaviour);
  const tools = base.tools as VerifyTools;
  const timed: VerifyTools = {
    runTestFile: (file, timeoutMs) => {
      clock += STEP_MS;
      return tools.runTestFile(file, timeoutMs);
    },
    runSpans: (sites, file, timeoutMs) => {
      clock += STEP_MS;
      return tools.runSpans(sites, file, timeoutMs);
    },
    typecheck: (file) => tools.typecheck(file),
  };
  const functions: VerifyFunction[] = [
    { fn: FN, mutants: [mutant('m1', 1)], cases: [probed(1)] },
    { fn: second, mutants: [{ ...mutant('m2', 10), groupId: 'g2' }], cases: [probed(2)] },
  ];
  return { ...base, functions, tools: timed, budget: startBudget(budgetMs, () => clock) };
}

/** Like inputOf, for the two-function file: candidate 0 is the input 1 and candidate 1 the input 2. */
const BOTH: Behaviour = { kills: { m1: [1], m2: [2] } };

describe('the functions of one file', () => {
  // All functions share one candidate run, one mutation run, and one confirmation of two plain runs and one mutation run: 5 steps.
  it('are proven together, with one mutation run to find the kills and one to confirm them', async () => {
    const calls = { spans: 0, plain: 0 };
    const base = twoFunctions(BOTH, 100 * STEP_MS);
    const tools = base.tools as VerifyTools;
    const counted: VerifyTools = {
      ...tools,
      runTestFile: (file, timeoutMs) => {
        calls.plain += 1;
        return tools.runTestFile(file, timeoutMs);
      },
      runSpans: (sites, file, timeoutMs) => {
        calls.spans += 1;
        return tools.runSpans(sites, file, timeoutMs);
      },
    };
    const result = await verifyFile({ ...base, tools: counted });
    expect(result.verified.map((test) => test.mutantIds)).toEqual([['m1'], ['m2']]);
    expect(result.unproven).toEqual([]);
    expect(result.text).toContain('expect(g(2)).toBe(4);');
    expect(calls).toEqual({ spans: 2, plain: 3 });
  });

  it('keep a rejection beside a verified test', async () => {
    const result = await verifyFile(twoFunctions({ kills: { m2: [2] } }, 100 * STEP_MS));
    expect(result.verified.map((test) => test.mutantIds)).toEqual([['m2']]);
    expect(result.unproven).toMatchObject([{ groupId: 'g1', status: 'rejected', reason: 'passes-on-mutant' }]);
  });

  it('are proven with the five steps they need together', async () => {
    const result = await verifyFile(twoFunctions(BOTH, 5 * STEP_MS + 1));
    expect(result.verified.map((test) => test.mutantIds)).toEqual([['m1'], ['m2']]);
  });

  it('are all not attempted when the slice runs out before the proof is done', async () => {
    const result = await verifyFile(twoFunctions(BOTH, 3 * STEP_MS));
    expect(result.verified).toEqual([]);
    expect(result.text).toBeNull();
    expect(result.unproven).toMatchObject([
      { groupId: 'g1', status: 'not-attempted', reason: 'budget', mutantIds: ['m1'] },
      { groupId: 'g2', status: 'not-attempted', reason: 'budget', mutantIds: ['m2'] },
    ]);
  });
});

describe('a test that does not type-check, with the real type check', () => {
  let project: TestProject;
  beforeAll(() => {
    project = createTestProject({ 'src/a.ts': 'export const f = (n: number): number => n * 2;\n' });
  });
  afterAll(() => project.cleanup());

  /** Only the type check is real: a candidate whose argument the parameter does not take is what makes it fail. */
  async function verify(args: readonly (number | string)[]) {
    const base = request({ kills: {} });
    const workspace = { root: project.dir, targetRoot: project.dir, dispose: () => undefined };
    const testFile = path.join(project.dir, base.applyTo);
    const names = (): string[] => [...fs.readFileSync(testFile, 'utf8').matchAll(/it\('(.*)', \(\) =>/g)].map((match) => match[1] as string);
    return verifyFile({
      ...base,
      workspace,
      functions: [
        {
          fn: FN,
          mutants: [mutant('m1', 1)],
          cases: args.map((arg, rank) => ({ candidate: { args: [arg], source: 'boundary' as const, rank }, outcome: { kind: 'value' as const, json: 4 } })),
        },
      ],
      tools: {
        runTestFile: () => Promise.resolve({ timedOut: false, output: '', file: { message: '', tests: names().map((name) => ({ name, passed: true, message: '' })) } }),
        runSpans: (sites) => Promise.resolve({ outcome: 'completed' as const, error: null, mutants: sites.map((site) => ({ ...site, status: 'Killed' as const, killedBy: names() })) }),
      },
    });
  }

  it('rejects it with the compiler message', async () => {
    const result = await verify(['two']);
    expect(result.unproven).toMatchObject([{ status: 'rejected', reason: 'type-error', detail: expect.stringContaining("not assignable to parameter of type 'number'") as string }]);
    expect(result.text).toBeNull();
  });

  it('takes another candidate that does type-check', async () => {
    const result = await verify(['two', 2]);
    expect(result.verified.map((test) => test.testName)).toEqual(['returns 4 when n is 2']);
    expect(result.text).not.toContain('two');
  });
});

describe('greedy cover', () => {
  const entry = (id: number, rank: number, args: number[]) => ({ id, candidate: { args, source: 'boundary' as const, rank }, outcome: { kind: 'value' as const, json: 0 } });

  it('breaks a tie by a case already chosen, then by rank, then by shorter arguments', () => {
    const cases = [entry(0, 2, [1]), entry(1, 1, [1000]), entry(2, 1, [5])];
    const all = () => true;
    expect(greedyCover(['a'], cases, all).map((pick) => pick.entry.id)).toEqual([2]);
    expect(greedyCover(['a'], cases, all, new Set([0])).map((pick) => pick.entry.id)).toEqual([0]);
  });

  it('leaves out what nothing kills', () => {
    expect(greedyCover(['a', 'b'], [entry(0, 0, [1])], (_entry, id) => id === 'a').map((pick) => pick.mutants)).toEqual([['a']]);
  });
});

describe('the suggestion slice', () => {
  it('is its own slice for each level', () => {
    expect(SUGGEST_LIMITS).toEqual({ 1: { maxGroups: 1, budgetMs: 60_000 }, 2: { maxGroups: 3, budgetMs: 120_000 }, 3: { maxGroups: 10, budgetMs: 240_000 } });
  });

  it('is estimated from a measured run, capped by the group limit and the slice', () => {
    expect(estimateSuggestMs(3, 2, { groups: 4, totalMs: 40_000 })).toBe(20_000);
    expect(estimateSuggestMs(1, 5, { groups: 1, totalMs: 10_000 })).toBe(10_000);
    expect(estimateSuggestMs(3, 10)).toBe(240_000);
    expect(estimateSuggestMs(2, 0)).toBe(0);
  });
});

describe('the Stryker pattern of a span', () => {
  it('turns 1-based columns into the 0-based ones Stryker reads', () => {
    expect(spanPattern({ file: 'src/[id].ts', start: { line: 2, column: 7 }, end: { line: 2, column: 25 } })).toBe('src/[[]id[]].ts:2:6-2:24');
  });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { applyIgnores, SourceStatements, type BaselineEntry, type IgnoreOutcome, type MutationEntry } from '../../src/baseline/index.js';
import { mutant, mutationFinding } from '../helpers/run-fixtures.js';

const S = 'return amount > 0;';
const REVIEW = 'BEFORE running bruise baseline';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function fn(name: string, body: string = S): string {
  return `export function ${name}(amount: number) {\n  ${body}\n}\n`;
}

function hashOf(statement: string): string {
  const hash = new SourceStatements('src/a.ts', statement).enclosing(1, 1)[0]?.hash;
  if (hash === undefined) throw new Error('no statement');
  return hash;
}

function entry(overrides: Partial<MutationEntry> = {}): MutationEntry {
  return {
    source: 'mutation',
    file: 'src/a.ts',
    mutator: 'EqualityOperator',
    replacement: 'amount >= 0',
    statement: hashOf(S),
    reason: 'accepted',
    ...overrides,
  };
}

function positions(source: string): { line: number; column: number }[] {
  return source.split('\n').flatMap((text, index) => {
    const column = text.indexOf('amount > 0');
    return column === -1 ? [] : [{ line: index + 1, column: column + 1 }];
  });
}

/** One survivor on every `amount > 0` of the source, checked against the entries. */
function check(
  source: string,
  entries: readonly BaselineEntry[],
  status: 'Survived' | 'Killed' = 'Survived',
  [startLine, endLine]: readonly [number, number] = [1, source.split('\n').length],
): IgnoreOutcome {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'bruise-scope-'));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src/a.ts'), source);
  const at = positions(source).filter(({ line }) => line >= startLine && line <= endLine);
  return applyIgnores({
    targetRoot: dir,
    baseline: { path: '/repo/bruise-baseline.json', prefix: '', present: true, entries },
    findings:
      status === 'Killed'
        ? []
        : at.map(({ line, column }) =>
            mutationFinding({
              file: 'src/a.ts',
              line,
              column,
              mutation: { mutatorName: 'EqualityOperator', replacement: 'amount >= 0', status, endLine: line, endColumn: column + 10, coveredBy: [], statement: null },
            }),
          ),
    mutants: at.map((start) => mutant({ file: 'src/a.ts', start, mutatorName: 'EqualityOperator', replacement: 'amount >= 0', status })),
    mutationRanges: [{ file: 'src/a.ts', startLine, endLine, kind: 'changed', staticRegion: false }],
    faultRanges: [],
    faulted: [],
    unfaulted: [],
  });
}

function reportedLines(outcome: IgnoreOutcome): number[] {
  return outcome.findings.map((finding) => finding.line);
}

describe('scoped baseline entries', () => {
  it.each([
    ['refundAmount', fn('refundAmount') + fn('storeCredit')],
    ['Wallet.refund', `export class Wallet {\n  refund(amount: number) {\n    ${S}\n  }\n  credit(amount: number) {\n    ${S}\n  }\n}\n`],
    ['card.charge', `export const card = {\n  charge(amount: number) {\n    ${S}\n  },\n};\nexport const cash = {\n  charge(amount: number) {\n    ${S}\n  },\n};\n`],
    ['api.card.charge', `export const api = {\n  card: {\n    charge: (amount: number) => {\n      ${S}\n    },\n  },\n  cash: {\n    charge: (amount: number) => {\n      ${S}\n    },\n  },\n};\n`],
    ["app.get('/a')", `app.get('/a', (amount) => {\n  ${S}\n});\napp.post('/a', (amount) => {\n  ${S}\n});\n`],
    ['', `declare const amount: number;\nif (amount) {\n  ${S}\n}\n${fn('other')}`],
  ])('hide only the copy in %j', (scope, source) => {
    const [accepted, other] = positions(source);
    const outcome = check(source, [entry({ scope })]);
    expect(outcome.ignored.map(({ finding }) => finding.line)).toEqual([accepted?.line]);
    expect(reportedLines(outcome)).toEqual([other?.line]);
    expect(outcome.stale).toEqual([]);
  });

  it('report every copy once the scope holds more than were accepted, and keep the entry', () => {
    const body = `if (amount) {\n    ${S}\n  }\n  if (!amount) {\n    ${S}\n  }\n  ${S}`;
    const outcome = check(fn('refundAmount', body), [entry({ scope: 'refundAmount', count: 2 })]);
    expect(outcome.findings).toHaveLength(3);
    expect(outcome.findings[0]?.message).toContain('accepts 2');
    expect(outcome.findings[0]?.message).toContain(REVIEW);
    expect(outcome.stale).toEqual([]);
    expect(outcome.notEvaluated).toEqual([]);
  });

  it('hide two copies accepted together', () => {
    const outcome = check(fn('refundAmount', `${S}\n  ${S}`), [entry({ scope: 'refundAmount', count: 2 })]);
    expect(outcome.findings).toEqual([]);
    expect(outcome.ignored).toHaveLength(2);
  });

  it('still hide a finding whose lines moved and that was reformatted', () => {
    const source = `\n\n${fn('refundAmount', 'return amount > 0   ; // positive')}`;
    expect(check(source, [entry({ scope: 'refundAmount' })]).findings).toEqual([]);
  });

  it('do not bring the original back for a new identical function elsewhere', () => {
    const outcome = check(fn('storeCredit') + fn('refundAmount'), [entry({ scope: 'refundAmount' })]);
    expect(reportedLines(outcome)).toEqual([2]);
    expect(outcome.ignored.map(({ finding }) => finding.line)).toEqual([5]);
  });

  it('are stale when their scope no longer holds the statement, or its mutant there is killed', () => {
    const accepted = entry({ scope: 'refundAmount' });
    expect(check(fn('storeCredit'), [accepted]).stale).toEqual([accepted]);
    expect(check(fn('refundAmount') + fn('storeCredit'), [accepted], 'Killed').stale).toEqual([accepted]);
  });
});

describe('killed mutants and copies outside the run', () => {
  // refundAmount is lines 1-3, storeCredit 4-6.
  const twoFunctions = fn('refundAmount') + fn('storeCredit');
  const twoCopies = fn('refundAmount', `${S}\n  ${S}`);

  it.each([
    ['without a scope, one of two copies in the run', twoFunctions, entry(), [4, 6]],
    ['without a scope, both copies in the run', twoFunctions, entry(), [1, 6]],
    ['accepted twice, one copy in the run', twoCopies, entry({ scope: 'refundAmount', count: 2 }), [2, 2]],
    ['now over its count, one copy in the run', twoCopies, entry({ scope: 'refundAmount' }), [3, 3]],
  ] as const)('do not make an entry stale: %s', (_label, source, accepted, range) => {
    expect(check(source, [accepted], 'Killed', range).stale).toEqual([]);
  });

  it('make an entry stale when every copy it covers is in the run', () => {
    const accepted = entry({ scope: 'refundAmount', count: 2 });
    expect(check(twoCopies, [accepted], 'Killed').stale).toEqual([accepted]);
  });
});

describe('scope names', () => {
  function scopeOfReturn(source: string): string | undefined {
    return new SourceStatements('src/a.ts', source).all().find((statement) => statement.hash === hashOf(S))?.scope;
  }

  it.each([
    ['a quoted property', `const h = { "order-paid": (amount) => {\n  ${S}\n} };`, `const h = { 'order-paid': (amount) => {\n  ${S}\n} };`, 'h.order-paid'],
    ['a property prettier unquotes', `const h = { "a": () => {\n  ${S}\n} };`, `const h = { a: () => {\n  ${S}\n} };`, 'h.a'],
    ['a method', `const h = { "a"() {\n  ${S}\n} };`, `const h = { a() {\n  ${S}\n} };`, 'h.a'],
    ['a getter', `class C { get "a"() {\n  ${S}\n} }`, `class C { get a() {\n  ${S}\n} }`, 'C.get a'],
    ['a setter', `class C { set "a"(v) {\n  ${S}\n} }`, `class C { set a(v) {\n  ${S}\n} }`, 'C.set a'],
    ['a computed name', `const h = { [ key + "x" ]() {\n  ${S}\n} };`, `const h = { [key+'x']() {\n  ${S}\n} };`, "h.[key+'x']"],
    ['an assignment', `exports[ "a" ] = () => {\n  ${S}\n};`, `exports['a'] = () => {\n  ${S}\n};`, "exports['a']"],
  ])('do not change when %s is reformatted', (_label, before, after, scope) => {
    expect([scopeOfReturn(before), scopeOfReturn(after)]).toEqual([scope, scope]);
  });
});

describe('entries without a scope', () => {
  it('keep hiding a statement that appears once in the file', () => {
    const outcome = check(fn('refundAmount'), [entry()]);
    expect(outcome.findings).toEqual([]);
    expect(outcome.ignored).toMatchObject([{ by: 'baseline', reason: 'accepted' }]);
  });

  it('hide nothing once the statement appears twice, and say to review first', () => {
    const outcome = check(fn('refundAmount') + fn('storeCredit'), [entry()]);
    expect(reportedLines(outcome)).toEqual([2, 5]);
    for (const finding of outcome.findings) {
      expect(finding.message).toContain(REVIEW);
      expect(finding.mutation?.baselineNote).toContain(REVIEW);
    }
    expect(outcome.stale).toEqual([]);
    expect(outcome.notEvaluated).toEqual([]);
  });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { groupFindings } from '../../src/grouping/index.js';
import type { Finding } from '../../src/orchestrator/index.js';
import { severityOf } from '../../src/severity/index.js';
import { faultFinding, mutationFinding } from '../helpers/run-fixtures.js';

const SOURCE = [
  'export function fee(total: number, member: boolean): number {',
  '  if (total > 120) return 0;',
  '  const limits = {',
  '    low: total + 1,',
  '    high: total - 1,',
  '  };',
  '  return member ? limits.low : limits.high;',
  '}',
  '',
].join('\n');

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function project(): string {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'bruise-group-'));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src/a.ts'), SOURCE);
  return dir;
}

function survivor(line: number, column: number, mutatorName: string, replacement: string, overrides: Partial<Finding> = {}): Finding {
  return mutationFinding({
    file: 'src/a.ts',
    line,
    column,
    mutation: { mutatorName, replacement, status: 'Survived', endLine: line, endColumn: column + 5, coveredBy: [], statement: null },
    ...overrides,
  });
}

describe('grouping survivors', () => {
  it('puts the mutants of one statement in one group and those of another in another', () => {
    const findings = [
      survivor(2, 7, 'ConditionalExpression', 'true'),
      survivor(2, 7, 'EqualityOperator', 'total >= 120'),
      survivor(2, 13, 'UnaryOperator', '+0'),
      survivor(7, 10, 'ConditionalExpression', 'false'),
    ];
    const groups = groupFindings(project(), findings);
    expect(groups.map((group) => [group.id, group.line, group.column, group.members.length])).toEqual([
      ['src/a.ts:2:3:survived', 2, 7, 3],
      ['src/a.ts:7:3:survived', 7, 10, 1],
    ]);
    expect(groups[0]?.mutators).toEqual(['ConditionalExpression', 'EqualityOperator', 'UnaryOperator']);
  });

  it('puts a statement nested inside another in a group of its own', () => {
    const groups = groupFindings(project(), [survivor(2, 7, 'ConditionalExpression', 'true'), survivor(2, 27, 'UnaryOperator', '+0')]);
    expect(groups.map((group) => [group.id, group.members.length])).toEqual([
      ['src/a.ts:2:3:survived', 1],
      ['src/a.ts:2:20:survived', 1],
    ]);
  });

  it('points a group over many lines at a mutated location and covers every member in its range', () => {
    const [group] = groupFindings(project(), [
      survivor(5, 11, 'ArithmeticOperator', 'total + 1'),
      survivor(4, 10, 'ArithmeticOperator', 'total - 1'),
    ]);
    expect(group).toMatchObject({ id: 'src/a.ts:3:3:survived', line: 4, column: 10, example: 'total - 1' });
    expect(group?.range).toEqual({ startLine: 4, startColumn: 10, endLine: 5, endColumn: 16 });
  });

  it('takes the example and its location from the same mutant, preferring one that says more than a literal', () => {
    const [group] = groupFindings(project(), [
      survivor(4, 10, 'ConditionalExpression', 'true'),
      survivor(5, 11, 'ArithmeticOperator', 'total + 1'),
    ]);
    expect(group).toMatchObject({ line: 5, column: 11, example: 'total + 1' });
  });

  it('keeps mutants that survived apart from mutants no test covers', () => {
    const uncovered = survivor(2, 26, 'BlockStatement', '{}', { kind: 'no-coverage', severity: severityOf('no-coverage', 0) });
    const groups = groupFindings(project(), [survivor(2, 7, 'EqualityOperator', 'total >= 120'), uncovered]);
    expect(groups.map((group) => [group.kind, group.members.length])).toEqual([
      ['survived', 1],
      ['no-coverage', 1],
    ]);
  });

  it('takes the highest severity of its members', () => {
    const [group] = groupFindings(project(), [
      survivor(2, 7, 'EqualityOperator', 'total >= 120'),
      survivor(2, 7, 'ConditionalExpression', 'true', { severity: severityOf('survived', 30) }),
    ]);
    expect(group?.severity).toEqual(severityOf('survived', 30));
  });

  it('gives the same groups whatever order the findings arrive in', () => {
    const findings = [
      survivor(2, 7, 'ConditionalExpression', 'true'),
      survivor(2, 7, 'EqualityOperator', 'total >= 120'),
      survivor(7, 10, 'ConditionalExpression', 'false'),
    ];
    const dir = project();
    const forward = groupFindings(dir, findings);
    const backward = groupFindings(dir, findings.toReversed());
    expect(backward.map(({ id, line, column, example }) => [id, line, column, example])).toEqual(
      forward.map(({ id, line, column, example }) => [id, line, column, example]),
    );
  });

  it('groups by position when the file has no statement there, and leaves fault and ignore findings out', () => {
    const missing = survivor(2, 7, 'EqualityOperator', 'x', { file: 'src/gone.ts' });
    const invalidIgnore = mutationFinding({ file: 'src/a.ts', line: 2, column: 1, kind: 'invalid-ignore', mutation: null });
    const groups = groupFindings(project(), [missing, faultFinding(), invalidIgnore]);
    expect(groups.map((group) => group.id)).toEqual(['src/gone.ts:2:7:survived']);
  });
});
